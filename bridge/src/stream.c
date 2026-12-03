// SPDX-License-Identifier: AGPL-3.0-only
//
// "stream": headless Remote Play session. No decoding, no rendering:
//   video_sample_cb  -> raw Annex-B access units -> Output (NUT, stream copy)
//   audio sink       -> libchiaki Opus decoder -> s16le PCM -> Output
#include "stream.h"
#include "output.h"
#include "util.h"

#include <chiaki/opusdecoder.h>
#include <chiaki/session.h>

#include <getopt.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define CONNECT_TIMEOUT_US (30ull * 1000000ull)
#define NO_VIDEO_TIMEOUT_US (15ull * 1000000ull)

static volatile sig_atomic_t signal_stop = 0;

static void on_signal(int sig)
{
	signal_stop = 1;
}

typedef struct
{
	ChiakiLog *log;
	ChiakiSession session;
	Output *output;
	ChiakiOpusDecoder opus;
	const char *login_pin;

	atomic_bool connected;
	atomic_bool quit;
	atomic_int quit_reason;
	atomic_bool login_pin_failed;

	// stats (updated from chiaki threads)
	atomic_uint_fast64_t frames;
	atomic_uint_fast64_t bytes;
	atomic_uint_fast64_t frames_lost;
	atomic_uint_fast64_t fec_failures;
	atomic_uint_fast64_t last_video_us;

	// audio clock, only touched from the audio thread
	unsigned audio_rate;
	uint64_t audio_next_us;
} StreamCtx;

static void request_idr_cb(void *user)
{
	StreamCtx *ctx = user;
	if(atomic_load(&ctx->connected))
		chiaki_session_request_idr(&ctx->session);
}

static void event_cb(ChiakiEvent *event, void *user)
{
	StreamCtx *ctx = user;
	switch(event->type)
	{
		case CHIAKI_EVENT_CONNECTED:
			atomic_store(&ctx->connected, true);
			CHIAKI_LOGI(ctx->log, "Remote Play session connected");
			bridge_emitf("\"event\":\"connected\"");
			break;
		case CHIAKI_EVENT_LOGIN_PIN_REQUEST:
			if(ctx->login_pin && !event->login_pin_request.pin_incorrect)
			{
				CHIAKI_LOGI(ctx->log, "Console requested login PIN, sending configured PIN");
				chiaki_session_set_login_pin(&ctx->session, (const uint8_t *)ctx->login_pin, strlen(ctx->login_pin));
			}
			else
			{
				CHIAKI_LOGE(ctx->log, "Console requested a login PIN %s",
					ctx->login_pin ? "and the configured one was wrong" : "but none is configured");
				bridge_emitf("\"event\":\"login_pin_required\",\"incorrect\":%s",
					event->login_pin_request.pin_incorrect ? "true" : "false");
				atomic_store(&ctx->login_pin_failed, true);
				chiaki_session_stop(&ctx->session);
			}
			break;
		case CHIAKI_EVENT_NICKNAME_RECEIVED:
		{
			char nick[128];
			event->server_nickname[sizeof(event->server_nickname) - 1] = '\0';
			json_escape(nick, sizeof(nick), event->server_nickname);
			bridge_emitf("\"event\":\"nickname\",\"nickname\":%s", nick);
			break;
		}
		case CHIAKI_EVENT_VIDEO_FEC_FAILURE:
			atomic_fetch_add(&ctx->fec_failures, 1);
			break;
		case CHIAKI_EVENT_QUIT:
		{
			char reason[256];
			json_escape(reason, sizeof(reason), event->quit.reason_str ? event->quit.reason_str : "");
			CHIAKI_LOGI(ctx->log, "Session quit: %s%s%s", chiaki_quit_reason_string(event->quit.reason),
				event->quit.reason_str ? " - " : "", event->quit.reason_str ? event->quit.reason_str : "");
			bridge_emitf("\"event\":\"quit\",\"reason\":%d,\"reason_name\":\"%s\",\"detail\":%s,\"error\":%s",
				(int)event->quit.reason, chiaki_quit_reason_string(event->quit.reason), reason,
				chiaki_quit_reason_is_error(event->quit.reason) ? "true" : "false");
			atomic_store(&ctx->quit_reason, (int)event->quit.reason);
			atomic_store(&ctx->quit, true);
			break;
		}
		default:
			// rumble, trigger effects, LED, keyboard... irrelevant for a capture bridge
			break;
	}
}

static bool video_cb(uint8_t *buf, size_t buf_size, int32_t frames_lost, bool frame_recovered, void *user)
{
	StreamCtx *ctx = user;
	uint64_t now = now_us();
	atomic_fetch_add(&ctx->frames, 1);
	atomic_fetch_add(&ctx->bytes, buf_size);
	if(frames_lost > 0)
		atomic_fetch_add(&ctx->frames_lost, (uint64_t)frames_lost);
	atomic_store(&ctx->last_video_us, now);
	output_push_video(ctx->output, buf, buf_size, now);
	// We do not decode, so the sample is always "accepted". Corruption is handled by
	// enable_idr_on_fec_failure, which makes libchiaki request a new IDR itself.
	return true;
}

static void audio_settings_cb(uint32_t channels, uint32_t rate, void *user)
{
	StreamCtx *ctx = user;
	CHIAKI_LOGI(ctx->log, "Audio: %u ch, %u Hz (Opus -> PCM)", channels, rate);
	ctx->audio_rate = rate ? rate : 48000;
	ctx->audio_next_us = 0;
	output_set_audio_format(ctx->output, channels, rate);
}

static void audio_frame_cb(int16_t *buf, size_t samples, void *user)
{
	StreamCtx *ctx = user;
	uint64_t now = now_us();
	// Sample-accurate audio clock that is re-anchored to the wall clock (shared with
	// video) whenever it drifts more than 60 ms, e.g. after packet loss.
	if(!ctx->audio_next_us || llabs((long long)now - (long long)ctx->audio_next_us) > 60000)
		ctx->audio_next_us = now;
	uint64_t ts = ctx->audio_next_us;
	ctx->audio_next_us += (uint64_t)samples * 1000000ull / (ctx->audio_rate ? ctx->audio_rate : 48000);
	output_push_audio(ctx->output, buf, samples, ts);
}

static void usage_stream(void)
{
	fprintf(stderr,
		"usage: ps5bridge stream --host ADDR --regist-key HEX --rp-key HEX --output PATH\n"
		"         [--resolution 360|540|720|1080] [--fps 30|60] [--bitrate KBPS]\n"
		"         [--codec h264|hevc] [--login-pin PIN] [--no-audio]\n"
		"         [--keyframe-interval SECONDS]  (ask the PS5 for a keyframe this often, 0 = off)\n");
}

int cmd_stream(ChiakiLog *log, int argc, char **argv)
{
	const char *host = NULL, *regist_key_hex = NULL, *rp_key_hex = NULL, *output_path = NULL;
	const char *login_pin = NULL;
	int resolution = 1080, fps = 60, bitrate = 0, keyframe_interval = 0;
	bool hevc = false, no_audio = false;

	static struct option opts[] = {
		{ "host", required_argument, NULL, 'h' },
		{ "regist-key", required_argument, NULL, 'r' },
		{ "rp-key", required_argument, NULL, 'k' },
		{ "output", required_argument, NULL, 'o' },
		{ "resolution", required_argument, NULL, 'R' },
		{ "fps", required_argument, NULL, 'f' },
		{ "bitrate", required_argument, NULL, 'b' },
		{ "codec", required_argument, NULL, 'c' },
		{ "login-pin", required_argument, NULL, 'p' },
		{ "no-audio", no_argument, NULL, 'A' },
		{ "keyframe-interval", required_argument, NULL, 'K' },
		{ 0 }
	};
	int c;
	while((c = getopt_long(argc, argv, "h:r:k:o:R:f:b:c:p:AK:", opts, NULL)) != -1)
	{
		switch(c)
		{
			case 'h': host = optarg; break;
			case 'r': regist_key_hex = optarg; break;
			case 'k': rp_key_hex = optarg; break;
			case 'o': output_path = optarg; break;
			case 'R': resolution = atoi(optarg); break;
			case 'f': fps = atoi(optarg); break;
			case 'b': bitrate = atoi(optarg); break;
			case 'c': hevc = strcmp(optarg, "hevc") == 0 || strcmp(optarg, "h265") == 0; break;
			case 'p': login_pin = optarg; break;
			case 'A': no_audio = true; break;
			case 'K': keyframe_interval = atoi(optarg); break;
			default: usage_stream(); return STREAM_EXIT_USAGE;
		}
	}
	if(!host || !regist_key_hex || !rp_key_hex || !output_path)
	{
		usage_stream();
		return STREAM_EXIT_USAGE;
	}

	ChiakiConnectInfo info = { 0 };
	info.ps5 = true;
	info.host = host;
	if(regist_key_from_hex(regist_key_hex, info.regist_key) < 0)
	{
		CHIAKI_LOGE(log, "Invalid --regist-key (expected hex)");
		return STREAM_EXIT_USAGE;
	}
	if(hex_decode(rp_key_hex, info.morning, sizeof(info.morning)) != (int)sizeof(info.morning))
	{
		CHIAKI_LOGE(log, "Invalid --rp-key (expected 32 hex chars)");
		return STREAM_EXIT_USAGE;
	}

	ChiakiVideoResolutionPreset res_preset = CHIAKI_VIDEO_RESOLUTION_PRESET_1080p;
	switch(resolution)
	{
		case 360: res_preset = CHIAKI_VIDEO_RESOLUTION_PRESET_360p; break;
		case 540: res_preset = CHIAKI_VIDEO_RESOLUTION_PRESET_540p; break;
		case 720: res_preset = CHIAKI_VIDEO_RESOLUTION_PRESET_720p; break;
		default: res_preset = CHIAKI_VIDEO_RESOLUTION_PRESET_1080p; break;
	}
	chiaki_connect_video_profile_preset(&info.video_profile, res_preset,
		fps == 30 ? CHIAKI_VIDEO_FPS_PRESET_30 : CHIAKI_VIDEO_FPS_PRESET_60);
	if(bitrate > 0)
		info.video_profile.bitrate = (unsigned)bitrate;
	info.video_profile.codec = hevc ? CHIAKI_CODEC_H265 : CHIAKI_CODEC_H264;
	info.video_profile_auto_downgrade = true;
	info.enable_keyboard = false;
	info.enable_dualsense = false;
	info.audio_video_disabled = no_audio ? CHIAKI_AUDIO_DISABLED : CHIAKI_NONE_DISABLED;
	info.auto_regist = false;
	info.holepunch_session = NULL;
	info.rudp_sock = NULL;
	info.packet_loss_max = 0.05;
	info.enable_idr_on_fec_failure = true;

	signal(SIGPIPE, SIG_IGN);
	struct sigaction sa = { 0 };
	sa.sa_handler = on_signal;
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);
	// SIGUSR1: the server wants a keyframe (an RTMP target (re)joined the stream).
	// Blocked here, before libchiaki starts its threads, so no thread is interrupted by
	// it; the main loop below picks it up with sigtimedwait().
	sigset_t idr_set;
	sigemptyset(&idr_set);
	sigaddset(&idr_set, SIGUSR1);
	pthread_sigmask(SIG_BLOCK, &idr_set, NULL);

	StreamCtx *ctx = calloc(1, sizeof(StreamCtx));
	ctx->log = log;
	ctx->login_pin = login_pin;
	ctx->audio_rate = 48000;

	OutputVideoInfo vinfo = {
		.is_hevc = hevc,
		.width = info.video_profile.width,
		.height = info.video_profile.height,
		.fps = info.video_profile.max_fps,
		.request_idr = request_idr_cb,
		.request_idr_user = ctx,
	};
	ctx->output = output_new(output_path, log, &vinfo);
	if(!ctx->output)
	{
		CHIAKI_LOGE(log, "Failed to create output");
		free(ctx);
		return STREAM_EXIT_CONNECT_FAILED;
	}
	if(no_audio)
		output_disable_audio(ctx->output);

	CHIAKI_LOGI(log, "Connecting to %s: %ux%u@%u, %u kbps, %s, audio %s", host,
		info.video_profile.width, info.video_profile.height, info.video_profile.max_fps,
		info.video_profile.bitrate, hevc ? "HEVC" : "H.264", no_audio ? "off" : "on");
	bridge_emitf("\"event\":\"connecting\",\"width\":%u,\"height\":%u,\"fps\":%u,\"bitrate\":%u,\"codec\":\"%s\"",
		info.video_profile.width, info.video_profile.height, info.video_profile.max_fps,
		info.video_profile.bitrate, hevc ? "hevc" : "h264");

	ChiakiErrorCode err = chiaki_session_init(&ctx->session, &info, log);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		CHIAKI_LOGE(log, "Session init failed: %s", chiaki_error_string(err));
		output_free(ctx->output);
		free(ctx);
		return STREAM_EXIT_CONNECT_FAILED;
	}

	chiaki_session_set_event_cb(&ctx->session, event_cb, ctx);
	chiaki_session_set_video_sample_cb(&ctx->session, video_cb, ctx);

	chiaki_opus_decoder_init(&ctx->opus, log);
	chiaki_opus_decoder_set_cb(&ctx->opus, audio_settings_cb, audio_frame_cb, ctx);
	ChiakiAudioSink audio_sink;
	chiaki_opus_decoder_get_sink(&ctx->opus, &audio_sink);
	chiaki_session_set_audio_sink(&ctx->session, &audio_sink);

	err = chiaki_session_start(&ctx->session);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		CHIAKI_LOGE(log, "Session start failed: %s", chiaki_error_string(err));
		chiaki_session_fini(&ctx->session);
		chiaki_opus_decoder_fini(&ctx->opus);
		output_free(ctx->output);
		free(ctx);
		return STREAM_EXIT_CONNECT_FAILED;
	}

	int exit_code = STREAM_EXIT_STOPPED;
	uint64_t start = now_us();
	uint64_t last_stats = start;
	uint64_t prev_frames = 0, prev_bytes = 0;
	bool stop_requested = false;
	// The PS5 only sends keyframes on request. Streaming platforms (Twitch, YouTube, Instagram)
	// expect one every 2-4 s, so with pass-through video we ask for them on a timer.
	uint64_t keyframe_interval_us = keyframe_interval > 0 && keyframe_interval <= 30 ? (uint64_t)keyframe_interval * 1000000ull : 0;
	uint64_t last_keyframe_req = start;
	if(keyframe_interval_us)
		CHIAKI_LOGI(log, "Requesting a keyframe every %d s", keyframe_interval);

	while(!atomic_load(&ctx->quit))
	{
		usleep(100000);
		uint64_t now = now_us();

		if(signal_stop && !stop_requested)
		{
			CHIAKI_LOGI(log, "Stop requested");
			stop_requested = true;
			chiaki_session_stop(&ctx->session);
		}

		bool connected = atomic_load(&ctx->connected);
		static const struct timespec no_wait = { 0, 0 };
		if(sigtimedwait(&idr_set, NULL, &no_wait) == SIGUSR1)
		{
			if(connected && !stop_requested)
			{
				CHIAKI_LOGI(log, "Keyframe requested by the server");
				chiaki_session_request_idr(&ctx->session);
				last_keyframe_req = now;
			}
		}
		if(keyframe_interval_us && connected && !stop_requested && now - last_keyframe_req >= keyframe_interval_us)
		{
			chiaki_session_request_idr(&ctx->session);
			last_keyframe_req = now;
		}
		if(!connected && !stop_requested && now - start > CONNECT_TIMEOUT_US)
		{
			CHIAKI_LOGE(log, "Timed out connecting to the console");
			exit_code = STREAM_EXIT_CONNECT_FAILED;
			stop_requested = true;
			chiaki_session_stop(&ctx->session);
		}
		uint64_t last_video = atomic_load(&ctx->last_video_us);
		uint64_t video_ref = last_video ? last_video : start;
		if(connected && !stop_requested && now - video_ref > NO_VIDEO_TIMEOUT_US)
		{
			CHIAKI_LOGE(log, "No video received for %llu s", (unsigned long long)(NO_VIDEO_TIMEOUT_US / 1000000));
			exit_code = STREAM_EXIT_NO_VIDEO;
			stop_requested = true;
			chiaki_session_stop(&ctx->session);
		}

		if(now - last_stats >= 1000000)
		{
			double dt = (double)(now - last_stats) / 1e6;
			uint64_t frames = atomic_load(&ctx->frames), bytes = atomic_load(&ctx->bytes);
			OutputStats os;
			output_get_stats(ctx->output, &os);
			bridge_emitf("\"type\":\"stats\",\"connected\":%s,\"fps\":%.1f,\"kbps\":%.0f,\"frames\":%llu,"
				"\"frames_lost\":%llu,\"fec_failures\":%llu,\"output_attached\":%s,\"output_written\":%llu,"
				"\"output_dropped\":%llu,\"output_reopens\":%llu,\"uptime\":%.0f",
				connected ? "true" : "false",
				(double)(frames - prev_frames) / dt,
				(double)(bytes - prev_bytes) * 8.0 / 1000.0 / dt,
				(unsigned long long)frames,
				(unsigned long long)atomic_load(&ctx->frames_lost),
				(unsigned long long)atomic_load(&ctx->fec_failures),
				os.reader_attached ? "true" : "false",
				(unsigned long long)os.packets_written,
				(unsigned long long)os.packets_dropped,
				(unsigned long long)os.reopen_count,
				(double)(now - start) / 1e6);
			prev_frames = frames;
			prev_bytes = bytes;
			last_stats = now;
		}
	}

	if(!stop_requested)
		chiaki_session_stop(&ctx->session);
	chiaki_session_join(&ctx->session);

	if(atomic_load(&ctx->login_pin_failed))
		exit_code = STREAM_EXIT_LOGIN_PIN;
	else if(exit_code == STREAM_EXIT_STOPPED && !signal_stop)
	{
		ChiakiQuitReason reason = (ChiakiQuitReason)atomic_load(&ctx->quit_reason);
		if(!atomic_load(&ctx->connected))
			exit_code = STREAM_EXIT_CONNECT_FAILED;
		else if(reason != CHIAKI_QUIT_REASON_STOPPED)
			exit_code = STREAM_EXIT_DISCONNECTED;
	}

	chiaki_session_fini(&ctx->session);
	output_free(ctx->output);
	chiaki_opus_decoder_fini(&ctx->opus);
	free(ctx);
	CHIAKI_LOGI(log, "Exiting with code %d", exit_code);
	return exit_code;
}

/* -------------------------------------------------------------------------- */
/* mux-test: feed an Annex-B H.264 file (with AUDs) + a sine tone into Output, */
/* in real time. Lets you verify the FFmpeg/RTMP side without a console.       */
/* -------------------------------------------------------------------------- */

int cmd_mux_test(ChiakiLog *log, int argc, char **argv)
{
	if(argc < 3)
	{
		fprintf(stderr, "usage: ps5bridge mux-test INPUT.h264 OUTPUT [fps] [seconds]\n");
		return STREAM_EXIT_USAGE;
	}
	const char *in_path = argv[1], *out_path = argv[2];
	int fps = argc > 3 ? atoi(argv[3]) : 30;
	int seconds = argc > 4 ? atoi(argv[4]) : 0;
	if(fps <= 0)
		fps = 30;

	FILE *f = fopen(in_path, "rb");
	if(!f)
	{
		CHIAKI_LOGE(log, "Cannot open %s", in_path);
		return 1;
	}
	fseek(f, 0, SEEK_END);
	long size = ftell(f);
	fseek(f, 0, SEEK_SET);
	uint8_t *data = malloc((size_t)size);
	if(fread(data, 1, (size_t)size, f) != (size_t)size)
	{
		fclose(f);
		free(data);
		return 1;
	}
	fclose(f);

	// split on access unit delimiters (H.264 NAL type 9)
	size_t *starts = malloc(sizeof(size_t) * ((size_t)size / 4 + 2));
	size_t n = 0;
	for(long i = 0; i + 4 < size; i++)
	{
		if(data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1 && (data[i + 4] & 0x1f) == 9)
			starts[n++] = (size_t)i;
	}
	starts[n] = (size_t)size;
	if(n == 0)
	{
		CHIAKI_LOGE(log, "No access unit delimiters found (encode with -bsf:v h264_metadata=aud=insert)");
		free(starts);
		free(data);
		return 1;
	}

	signal(SIGPIPE, SIG_IGN);
	struct sigaction sa = { 0 };
	sa.sa_handler = on_signal;
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);

	OutputVideoInfo vinfo = { .is_hevc = false, .width = 1280, .height = 720, .fps = (unsigned)fps };
	Output *out = output_new(out_path, log, &vinfo);
	output_set_audio_format(out, 2, 48000);

	int16_t pcm[480 * 2];
	double phase = 0;
	uint64_t start = now_us(), next_video = start, next_audio = start;
	size_t frame = 0;
	while(!signal_stop)
	{
		uint64_t now = now_us();
		if(seconds > 0 && now - start > (uint64_t)seconds * 1000000ull)
			break;
		if(now >= next_video)
		{
			size_t idx = frame % n;
			output_push_video(out, data + starts[idx], starts[idx + 1] - starts[idx], next_video);
			frame++;
			next_video += 1000000ull / (unsigned)fps;
		}
		if(now >= next_audio)
		{
			for(int i = 0; i < 480; i++)
			{
				int16_t s = (int16_t)(sin(phase) * 3000);
				pcm[i * 2] = pcm[i * 2 + 1] = s;
				phase += 2 * M_PI * 440.0 / 48000.0;
			}
			output_push_audio(out, pcm, 480, next_audio);
			next_audio += 10000;
		}
		usleep(2000);
	}
	output_free(out);
	free(starts);
	free(data);
	return 0;
}

// SPDX-License-Identifier: AGPL-3.0-only
#include "output.h"
#include "util.h"

#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define QUEUE_MAX_ITEMS 600 // ~5 s of 60 fps video plus audio
#define AUDIO_WAIT_US 3000000 // how long to wait for the audio header before opening
#define AVIO_BUF_SIZE 65536

typedef enum { PKT_VIDEO, PKT_AUDIO } PktType;

typedef struct pkt_t
{
	struct pkt_t *next;
	PktType type;
	bool key;
	uint64_t ts_us;
	size_t size;
	uint8_t data[];
} Pkt;

struct output_t
{
	char *path;
	ChiakiLog *log;
	OutputVideoInfo video;

	pthread_t thread;
	pthread_mutex_t mutex;
	pthread_cond_t cond;
	bool stop;

	Pkt *head, *tail;
	size_t queue_len;

	// audio format
	bool audio_disabled;
	bool audio_known;
	unsigned audio_channels, audio_rate;
	uint64_t first_video_us;

	OutputStats stats;

	// writer-thread-only state
	int fd;
	AVFormatContext *oc;
	AVStream *vst, *ast;
	bool oc_has_audio;
	unsigned oc_audio_channels;
	bool need_key;
	bool have_t0;
	uint64_t t0;
	int64_t last_vpts, last_apts;
	bool write_failed;
};

/* -------------------------------------------------------------------------- */

bool annexb_is_keyframe(const uint8_t *buf, size_t size, bool hevc)
{
	for(size_t i = 0; i + 3 < size; i++)
	{
		if(buf[i] != 0 || buf[i + 1] != 0)
			continue;
		size_t nal;
		if(buf[i + 2] == 1)
			nal = i + 3;
		else if(buf[i + 2] == 0 && buf[i + 3] == 1 && i + 4 < size)
			nal = i + 4;
		else
			continue;
		if(nal >= size)
			break;
		if(hevc)
		{
			unsigned t = (buf[nal] >> 1) & 0x3f;
			if((t >= 16 && t <= 21) || t == 32 || t == 33)
				return true;
		}
		else
		{
			unsigned t = buf[nal] & 0x1f;
			if(t == 5 || t == 7)
				return true;
		}
		i = nal;
	}
	return false;
}

/* -------------------------------------------------------------------------- */
/* queue                                                                       */
/* -------------------------------------------------------------------------- */

static void queue_push(Output *out, Pkt *p)
{
	pthread_mutex_lock(&out->mutex);
	while(out->queue_len >= QUEUE_MAX_ITEMS && out->head)
	{
		Pkt *old = out->head;
		out->head = old->next;
		if(!out->head)
			out->tail = NULL;
		out->queue_len--;
		out->stats.packets_dropped++;
		free(old);
	}
	p->next = NULL;
	if(out->tail)
		out->tail->next = p;
	else
		out->head = p;
	out->tail = p;
	out->queue_len++;
	pthread_cond_signal(&out->cond);
	pthread_mutex_unlock(&out->mutex);
}

/** pop with timeout. Called with mutex held, returns with mutex held. */
static Pkt *queue_pop_locked(Output *out, uint64_t timeout_us)
{
	if(!out->head && !out->stop)
	{
		struct timespec ts;
		clock_gettime(CLOCK_REALTIME, &ts);
		uint64_t ns = (uint64_t)ts.tv_nsec + timeout_us * 1000ull;
		ts.tv_sec += (time_t)(ns / 1000000000ull);
		ts.tv_nsec = (long)(ns % 1000000000ull);
		pthread_cond_timedwait(&out->cond, &out->mutex, &ts);
	}
	Pkt *p = out->head;
	if(p)
	{
		out->head = p->next;
		if(!out->head)
			out->tail = NULL;
		out->queue_len--;
	}
	return p;
}

static void queue_drain_locked(Output *out)
{
	while(out->head)
	{
		Pkt *p = out->head;
		out->head = p->next;
		out->stats.packets_dropped++;
		free(p);
	}
	out->tail = NULL;
	out->queue_len = 0;
}

/* -------------------------------------------------------------------------- */
/* muxer                                                                       */
/* -------------------------------------------------------------------------- */

#if LIBAVFORMAT_VERSION_MAJOR >= 61
static int avio_write_cb(void *opaque, const uint8_t *buf, int buf_size)
#else
static int avio_write_cb(void *opaque, uint8_t *buf, int buf_size)
#endif
{
	Output *out = opaque;
	int written = 0;
	while(written < buf_size)
	{
		ssize_t r = write(out->fd, buf + written, (size_t)(buf_size - written));
		if(r < 0)
		{
			if(errno == EINTR)
				continue;
			out->write_failed = true;
			return AVERROR(errno);
		}
		written += (int)r;
	}
	return buf_size;
}

static void mux_close(Output *out)
{
	if(out->oc)
	{
		if(!out->write_failed)
			av_write_trailer(out->oc);
		if(out->oc->pb)
		{
			av_freep(&out->oc->pb->buffer);
			avio_context_free(&out->oc->pb);
		}
		avformat_free_context(out->oc);
		out->oc = NULL;
	}
	if(out->fd >= 0 && out->fd != STDOUT_FILENO)
		close(out->fd);
	out->fd = -1;
	pthread_mutex_lock(&out->mutex);
	bool was_attached = out->stats.reader_attached;
	out->stats.reader_attached = false;
	pthread_mutex_unlock(&out->mutex);
	if(was_attached)
		bridge_emitf("\"event\":\"output_closed\"");
}

/** Try to open the output fd without blocking. @return 1 opened, 0 no reader yet, -1 error */
static int try_open_fd(Output *out)
{
	if(strcmp(out->path, "-") == 0)
	{
		out->fd = STDOUT_FILENO;
		return 1;
	}
	struct stat st;
	if(stat(out->path, &st) != 0)
	{
		if(mkfifo(out->path, 0600) != 0 && errno != EEXIST)
		{
			CHIAKI_LOGE(out->log, "mkfifo(%s) failed: %s", out->path, strerror(errno));
			return -1;
		}
		if(stat(out->path, &st) != 0)
			return -1;
	}
	if(S_ISFIFO(st.st_mode))
	{
		int fd = open(out->path, O_WRONLY | O_NONBLOCK | O_CLOEXEC);
		if(fd < 0)
			return errno == ENXIO ? 0 : -1;
		int flags = fcntl(fd, F_GETFL);
		fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
		out->fd = fd;
		return 1;
	}
	// regular file (debugging): truncate and write
	int fd = open(out->path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
	if(fd < 0)
		return -1;
	out->fd = fd;
	return 1;
}

static bool mux_open(Output *out)
{
	pthread_mutex_lock(&out->mutex);
	bool with_audio = !out->audio_disabled;
	unsigned channels = out->audio_known ? out->audio_channels : 2;
	unsigned rate = out->audio_known ? out->audio_rate : 48000;
	pthread_mutex_unlock(&out->mutex);

	out->write_failed = false;
	if(avformat_alloc_output_context2(&out->oc, NULL, "nut", NULL) < 0 || !out->oc)
	{
		CHIAKI_LOGE(out->log, "Failed to allocate NUT muxer");
		return false;
	}
	out->oc->flags |= AVFMT_FLAG_FLUSH_PACKETS;

	out->vst = avformat_new_stream(out->oc, NULL);
	out->vst->id = 0;
	AVCodecParameters *vp = out->vst->codecpar;
	vp->codec_type = AVMEDIA_TYPE_VIDEO;
	vp->codec_id = out->video.is_hevc ? AV_CODEC_ID_HEVC : AV_CODEC_ID_H264;
	vp->width = (int)out->video.width;
	vp->height = (int)out->video.height;
	vp->format = AV_PIX_FMT_YUV420P;
	out->vst->time_base = (AVRational){ 1, 1000000 };
	out->vst->avg_frame_rate = (AVRational){ (int)out->video.fps, 1 };

	out->ast = NULL;
	out->oc_has_audio = with_audio;
	out->oc_audio_channels = channels;
	if(with_audio)
	{
		out->ast = avformat_new_stream(out->oc, NULL);
		out->ast->id = 1;
		AVCodecParameters *ap = out->ast->codecpar;
		ap->codec_type = AVMEDIA_TYPE_AUDIO;
		ap->codec_id = AV_CODEC_ID_PCM_S16LE;
		ap->sample_rate = (int)rate;
		av_channel_layout_default(&ap->ch_layout, (int)channels);
		ap->bits_per_coded_sample = 16;
		ap->block_align = (int)channels * 2;
		ap->bit_rate = (int64_t)rate * channels * 16;
		out->ast->time_base = (AVRational){ 1, 1000000 };
	}

	uint8_t *buf = av_malloc(AVIO_BUF_SIZE);
	out->oc->pb = avio_alloc_context(buf, AVIO_BUF_SIZE, 1, out, NULL, avio_write_cb, NULL);
	if(!out->oc->pb)
	{
		av_free(buf);
		mux_close(out);
		return false;
	}
	out->oc->pb->seekable = 0;

	AVDictionary *opts = NULL;
	int r = avformat_write_header(out->oc, &opts);
	av_dict_free(&opts);
	if(r < 0)
	{
		char e[128];
		av_strerror(r, e, sizeof(e));
		CHIAKI_LOGE(out->log, "Failed to write NUT header: %s", e);
		mux_close(out);
		return false;
	}
	avio_flush(out->oc->pb);
	if(out->write_failed)
	{
		mux_close(out);
		return false;
	}

	out->need_key = true;
	out->have_t0 = false;
	out->last_vpts = -1;
	out->last_apts = -1;

	pthread_mutex_lock(&out->mutex);
	out->stats.reader_attached = true;
	out->stats.reopen_count++;
	pthread_mutex_unlock(&out->mutex);

	CHIAKI_LOGI(out->log, "Output attached (%s%s), waiting for keyframe",
		out->video.is_hevc ? "HEVC" : "H.264", with_audio ? " + PCM audio" : "");
	bridge_emitf("\"event\":\"output_open\",\"audio\":%s,\"channels\":%u,\"rate\":%u",
		with_audio ? "true" : "false", channels, rate);
	if(out->video.request_idr)
		out->video.request_idr(out->video.request_idr_user);
	return true;
}

static void mux_write(Output *out, Pkt *p)
{
	if(p->type == PKT_VIDEO)
	{
		if(out->need_key)
		{
			if(!p->key)
			{
				out->stats.packets_dropped++;
				return;
			}
			out->need_key = false;
			CHIAKI_LOGI(out->log, "Keyframe received, streaming to output");
		}
		if(!out->have_t0)
		{
			out->t0 = p->ts_us;
			out->have_t0 = true;
		}
	}
	else
	{
		// start audio together with the first video keyframe; drop audio whose channel
		// count doesn't match the track (format changed after the header was written)
		if(!out->oc_has_audio || !out->have_t0 || p->size % (out->oc_audio_channels * 2) != 0)
		{
			out->stats.packets_dropped++;
			return;
		}
	}

	if(p->ts_us < out->t0)
	{
		out->stats.packets_dropped++;
		return;
	}
	int64_t pts = (int64_t)(p->ts_us - out->t0);
	int64_t *last = p->type == PKT_VIDEO ? &out->last_vpts : &out->last_apts;
	if(pts <= *last)
		pts = *last + 1;
	*last = pts;

	AVStream *st = p->type == PKT_VIDEO ? out->vst : out->ast;
	AVPacket *pkt = av_packet_alloc();
	pkt->data = p->data;
	pkt->size = (int)p->size;
	pkt->stream_index = st->index;
	pkt->pts = pkt->dts = av_rescale_q(pts, (AVRational){ 1, 1000000 }, st->time_base);
	if(p->type == PKT_VIDEO && p->key)
		pkt->flags |= AV_PKT_FLAG_KEY;
	if(p->type == PKT_AUDIO)
		pkt->flags |= AV_PKT_FLAG_KEY;

	int r = av_write_frame(out->oc, pkt);
	av_packet_free(&pkt);
	if(r < 0 || out->write_failed)
	{
		CHIAKI_LOGW(out->log, "Output reader went away, waiting for a new reader");
		mux_close(out);
		return;
	}
	pthread_mutex_lock(&out->mutex);
	out->stats.packets_written++;
	out->stats.bytes_written += p->size;
	pthread_mutex_unlock(&out->mutex);
}

static void *writer_thread(void *user)
{
	Output *out = user;
	while(1)
	{
		pthread_mutex_lock(&out->mutex);
		if(out->stop)
		{
			pthread_mutex_unlock(&out->mutex);
			break;
		}

		if(!out->oc)
		{
			// Open only once we know the audio format (or gave up waiting for it).
			bool ready = out->audio_disabled || out->audio_known
				|| (out->first_video_us && now_us() - out->first_video_us > AUDIO_WAIT_US);
			// Keep the queue short while nobody is reading, but keep the most recent
			// packets so that a keyframe arriving right before attach isn't lost.
			while(out->queue_len > 8)
			{
				Pkt *old = out->head;
				out->head = old->next;
				out->queue_len--;
				out->stats.packets_dropped++;
				free(old);
			}
			if(!out->head)
				out->tail = NULL;
			pthread_mutex_unlock(&out->mutex);

			if(ready)
			{
				int r = try_open_fd(out);
				if(r == 1)
				{
					if(mux_open(out))
						continue;
				}
				else if(r < 0)
					CHIAKI_LOGE(out->log, "Cannot open output %s: %s", out->path, strerror(errno));
			}
			usleep(100000);
			continue;
		}

		Pkt *p = queue_pop_locked(out, 200000);
		pthread_mutex_unlock(&out->mutex);
		if(!p)
			continue;
		mux_write(out, p);
		free(p);
	}

	mux_close(out);
	pthread_mutex_lock(&out->mutex);
	queue_drain_locked(out);
	pthread_mutex_unlock(&out->mutex);
	return NULL;
}

/* -------------------------------------------------------------------------- */
/* public                                                                      */
/* -------------------------------------------------------------------------- */

Output *output_new(const char *path, ChiakiLog *log, const OutputVideoInfo *video_info)
{
	Output *out = calloc(1, sizeof(Output));
	if(!out)
		return NULL;
	out->path = strdup(path);
	out->log = log;
	out->video = *video_info;
	out->fd = -1;
	pthread_mutex_init(&out->mutex, NULL);
	pthread_cond_init(&out->cond, NULL);
	if(pthread_create(&out->thread, NULL, writer_thread, out) != 0)
	{
		free(out->path);
		free(out);
		return NULL;
	}
	return out;
}

void output_set_audio_format(Output *out, unsigned channels, unsigned rate)
{
	pthread_mutex_lock(&out->mutex);
	if(!out->audio_known)
	{
		out->audio_known = true;
		out->audio_channels = channels;
		out->audio_rate = rate;
	}
	else if(out->audio_channels != channels || out->audio_rate != rate)
		CHIAKI_LOGW(out->log, "Audio format changed to %u ch / %u Hz, ignoring", channels, rate);
	pthread_mutex_unlock(&out->mutex);
}

void output_disable_audio(Output *out)
{
	pthread_mutex_lock(&out->mutex);
	out->audio_disabled = true;
	pthread_mutex_unlock(&out->mutex);
}

void output_push_video(Output *out, const uint8_t *buf, size_t size, uint64_t ts_us)
{
	Pkt *p = malloc(sizeof(Pkt) + size + AV_INPUT_BUFFER_PADDING_SIZE);
	if(!p)
		return;
	p->type = PKT_VIDEO;
	p->ts_us = ts_us;
	p->size = size;
	p->key = annexb_is_keyframe(buf, size, out->video.is_hevc);
	memcpy(p->data, buf, size);
	memset(p->data + size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
	pthread_mutex_lock(&out->mutex);
	if(!out->first_video_us)
		out->first_video_us = ts_us;
	pthread_mutex_unlock(&out->mutex);
	queue_push(out, p);
}

void output_push_audio(Output *out, const int16_t *pcm, size_t samples_per_channel, uint64_t ts_us)
{
	pthread_mutex_lock(&out->mutex);
	unsigned channels = out->audio_known ? out->audio_channels : 2;
	pthread_mutex_unlock(&out->mutex);
	size_t size = samples_per_channel * channels * sizeof(int16_t);
	Pkt *p = malloc(sizeof(Pkt) + size + AV_INPUT_BUFFER_PADDING_SIZE);
	if(!p)
		return;
	p->type = PKT_AUDIO;
	p->ts_us = ts_us;
	p->size = size;
	p->key = true;
	memcpy(p->data, pcm, size);
	memset(p->data + size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
	queue_push(out, p);
}

void output_get_stats(Output *out, OutputStats *stats)
{
	pthread_mutex_lock(&out->mutex);
	*stats = out->stats;
	pthread_mutex_unlock(&out->mutex);
}

void output_free(Output *out)
{
	if(!out)
		return;
	pthread_mutex_lock(&out->mutex);
	out->stop = true;
	pthread_cond_broadcast(&out->cond);
	pthread_mutex_unlock(&out->mutex);
	pthread_join(out->thread, NULL);
	pthread_mutex_destroy(&out->mutex);
	pthread_cond_destroy(&out->cond);
	free(out->path);
	free(out);
}

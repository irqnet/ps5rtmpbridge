// SPDX-License-Identifier: AGPL-3.0-only
#ifndef PS5BRIDGE_OUTPUT_H
#define PS5BRIDGE_OUTPUT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include <chiaki/log.h>

/*
 * Output: muxes raw Annex-B video access units and interleaved s16le PCM into a
 * NUT stream written to a named pipe (or stdout with path "-").
 *
 * All muxing and I/O happens on a dedicated writer thread, so libchiaki's
 * receive threads never block. When no reader is attached (FFmpeg restarting),
 * packets are dropped. When a reader attaches, a fresh NUT header is written and
 * output resumes on the next keyframe (an IDR is requested through the callback).
 */

typedef struct output_t Output;

typedef void (*OutputRequestIdrCb)(void *user);

typedef struct
{
	bool is_hevc;
	unsigned width, height, fps;
	OutputRequestIdrCb request_idr;
	void *request_idr_user;
} OutputVideoInfo;

typedef struct
{
	bool reader_attached;
	uint64_t packets_written;
	uint64_t packets_dropped;
	uint64_t bytes_written;
	uint64_t reopen_count;
} OutputStats;

Output *output_new(const char *path, ChiakiLog *log, const OutputVideoInfo *video_info);
/** Must be called before audio is pushed. May be called once. */
void output_set_audio_format(Output *out, unsigned channels, unsigned rate);
/** Disable waiting for an audio format (no audio track will be written). */
void output_disable_audio(Output *out);
void output_push_video(Output *out, const uint8_t *buf, size_t size, uint64_t ts_us);
void output_push_audio(Output *out, const int16_t *pcm, size_t samples_per_channel, uint64_t ts_us);
void output_get_stats(Output *out, OutputStats *stats);
void output_free(Output *out);

bool annexb_is_keyframe(const uint8_t *buf, size_t size, bool hevc);

#endif

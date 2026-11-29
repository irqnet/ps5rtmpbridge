// SPDX-License-Identifier: AGPL-3.0-only
#ifndef PS5BRIDGE_UTIL_H
#define PS5BRIDGE_UTIL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include <chiaki/log.h>

/*
 * Wire protocol towards the supervisor (server/src/chiaki.ts):
 *   - every line on stderr that starts with "@@" is a JSON object (event / stats)
 *   - every other stderr line is a human readable log line
 *   - one-shot commands (discover/register/wakeup) print one JSON result on stdout
 */

/** Thread-safe line output on stderr. */
void bridge_emit_raw(const char *line);

/** Emit "@@{...}" where json_body is the inner part of the object (without braces). */
void bridge_emitf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/** chiaki log callback that writes "[L] msg" lines through bridge_emit_raw. */
void bridge_log_cb(ChiakiLogLevel level, const char *msg, void *user);
void bridge_log_init(ChiakiLog *log, bool verbose);

/** Append a JSON string literal (with quotes) for s into buf. */
void json_escape(char *out, size_t out_size, const char *s);

void hex_encode(const uint8_t *in, size_t in_size, char *out /* 2*in_size+1 */);
/** @return number of bytes decoded, or -1 on error */
int hex_decode(const char *in, uint8_t *out, size_t out_size);

uint64_t now_us(void);

#endif

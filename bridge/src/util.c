// SPDX-License-Identifier: AGPL-3.0-only
#include "util.h"

#include <pthread.h>
#include <stdarg.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t emit_mutex = PTHREAD_MUTEX_INITIALIZER;

void bridge_emit_raw(const char *line)
{
	pthread_mutex_lock(&emit_mutex);
	fputs(line, stderr);
	fputc('\n', stderr);
	fflush(stderr);
	pthread_mutex_unlock(&emit_mutex);
}

void bridge_emitf(const char *fmt, ...)
{
	char buf[4096];
	buf[0] = '@';
	buf[1] = '@';
	buf[2] = '{';
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(buf + 3, sizeof(buf) - 5, fmt, ap);
	va_end(ap);
	if(n < 0)
		return;
	size_t len = strlen(buf);
	buf[len] = '}';
	buf[len + 1] = '\0';
	bridge_emit_raw(buf);
}

void bridge_log_cb(ChiakiLogLevel level, const char *msg, void *user)
{
	char buf[2048];
	snprintf(buf, sizeof(buf), "[%c] %s", chiaki_log_level_char(level), msg);
	// never let a log line look like a structured message
	if(buf[0] == '@')
		buf[0] = '?';
	bridge_emit_raw(buf);
}

void bridge_log_init(ChiakiLog *log, bool verbose)
{
	uint32_t mask = verbose ? CHIAKI_LOG_ALL : (CHIAKI_LOG_ALL & ~CHIAKI_LOG_VERBOSE & ~CHIAKI_LOG_DEBUG);
	chiaki_log_init(log, mask, bridge_log_cb, NULL);
}

void json_escape(char *out, size_t out_size, const char *s)
{
	size_t o = 0;
	if(out_size < 3)
	{
		if(out_size)
			out[0] = '\0';
		return;
	}
	out[o++] = '"';
	for(const unsigned char *p = (const unsigned char *)(s ? s : ""); *p && o + 8 < out_size; p++)
	{
		unsigned char c = *p;
		if(c == '"' || c == '\\')
		{
			out[o++] = '\\';
			out[o++] = (char)c;
		}
		else if(c == '\n')
		{
			out[o++] = '\\';
			out[o++] = 'n';
		}
		else if(c < 0x20)
			o += (size_t)snprintf(out + o, out_size - o, "\\u%04x", c);
		else
			out[o++] = (char)c;
	}
	out[o++] = '"';
	out[o] = '\0';
}

void hex_encode(const uint8_t *in, size_t in_size, char *out)
{
	static const char digits[] = "0123456789abcdef";
	for(size_t i = 0; i < in_size; i++)
	{
		out[i * 2] = digits[in[i] >> 4];
		out[i * 2 + 1] = digits[in[i] & 0xf];
	}
	out[in_size * 2] = '\0';
}

static int hexval(char c)
{
	if(c >= '0' && c <= '9')
		return c - '0';
	if(c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	if(c >= 'A' && c <= 'F')
		return c - 'A' + 10;
	return -1;
}

int hex_decode(const char *in, uint8_t *out, size_t out_size)
{
	size_t len = strlen(in);
	if(len % 2 || len / 2 > out_size)
		return -1;
	for(size_t i = 0; i < len / 2; i++)
	{
		int hi = hexval(in[i * 2]), lo = hexval(in[i * 2 + 1]);
		if(hi < 0 || lo < 0)
			return -1;
		out[i] = (uint8_t)((hi << 4) | lo);
	}
	return (int)(len / 2);
}

uint64_t now_us(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
}

// SPDX-License-Identifier: AGPL-3.0-only
#ifndef PS5BRIDGE_STREAM_H
#define PS5BRIDGE_STREAM_H

#include <chiaki/log.h>
#include <chiaki/regist.h>

/** Exit codes of "ps5bridge stream" */
#define STREAM_EXIT_STOPPED 0         // stopped by SIGTERM/SIGINT
#define STREAM_EXIT_USAGE 2
#define STREAM_EXIT_CONNECT_FAILED 10 // could not establish a session
#define STREAM_EXIT_DISCONNECTED 11   // session ended (console went to rest, network, ...)
#define STREAM_EXIT_LOGIN_PIN 12      // console asked for a login passcode we don't have
#define STREAM_EXIT_NO_VIDEO 13       // watchdog: connected but no video

int cmd_stream(ChiakiLog *log, int argc, char **argv);
int cmd_mux_test(ChiakiLog *log, int argc, char **argv);
int regist_key_from_hex(const char *hex, char out[CHIAKI_SESSION_AUTH_SIZE]);

#endif

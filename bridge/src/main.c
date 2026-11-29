// SPDX-License-Identifier: AGPL-3.0-only
//
// ps5bridge - headless PlayStation 5 Remote Play shim on top of libchiaki (chiaki-ng).
//
//   ps5bridge discover [--host ADDR] [--timeout SEC]
//   ps5bridge wakeup   --host ADDR --regist-key HEX
//   ps5bridge register --host ADDR --account-id BASE64 --pin 12345678 [--broadcast]
//   ps5bridge stream   --host ADDR --regist-key HEX --rp-key HEX --output FIFO [...]
//
// See util.h for the stdout/stderr protocol.

#include "util.h"
#include "stream.h"

#include <chiaki/base64.h>
#include <chiaki/common.h>
#include <chiaki/discovery.h>
#include <chiaki/regist.h>

#include <arpa/inet.h>
#include <getopt.h>
#include <netdb.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static bool verbose = false;

static void usage(void)
{
	fprintf(stderr,
		"usage: ps5bridge [-v] <command> [options]\n"
		"\n"
		"commands:\n"
		"  discover  [--host ADDR] [--timeout SEC]   search for consoles (default: broadcast)\n"
		"  wakeup    --host ADDR --regist-key HEX     wake a console from rest mode\n"
		"  register  --host ADDR --account-id B64 --pin PIN [--broadcast]\n"
		"  stream    --host ADDR --regist-key HEX --rp-key HEX --output PATH\n"
		"            [--resolution 360|540|720|1080] [--fps 30|60] [--bitrate KBPS]\n"
		"            [--codec h264|hevc] [--login-pin PIN] [--no-audio]\n");
}

/* -------------------------------------------------------------------------- */
/* discover                                                                    */
/* -------------------------------------------------------------------------- */

#define MAX_HOSTS 32

typedef struct
{
	pthread_mutex_t mutex;
	char *entries[MAX_HOSTS];
	char addrs[MAX_HOSTS][64];
	size_t count;
} DiscoverResult;

static void discover_cb(ChiakiDiscoveryHost *host, void *user)
{
	DiscoverResult *res = user;
	if(!host->host_addr)
		return;

	pthread_mutex_lock(&res->mutex);
	for(size_t i = 0; i < res->count; i++)
	{
		if(strcmp(res->addrs[i], host->host_addr) == 0)
		{
			pthread_mutex_unlock(&res->mutex);
			return;
		}
	}
	if(res->count >= MAX_HOSTS)
	{
		pthread_mutex_unlock(&res->mutex);
		return;
	}

	char addr[128], name[256], type[64], id[64], ver[64], app[256], title[64];
	json_escape(addr, sizeof(addr), host->host_addr);
	json_escape(name, sizeof(name), host->host_name);
	json_escape(type, sizeof(type), host->host_type);
	json_escape(id, sizeof(id), host->host_id);
	json_escape(ver, sizeof(ver), host->system_version);
	json_escape(app, sizeof(app), host->running_app_name);
	json_escape(title, sizeof(title), host->running_app_titleid);

	const char *state = "unknown";
	if(host->state == CHIAKI_DISCOVERY_HOST_STATE_READY)
		state = "ready";
	else if(host->state == CHIAKI_DISCOVERY_HOST_STATE_STANDBY)
		state = "standby";

	char *entry = malloc(1400);
	if(entry)
	{
		snprintf(entry, 1400,
			"{\"host\":%s,\"state\":\"%s\",\"ps5\":%s,\"name\":%s,\"type\":%s,\"id\":%s,"
			"\"system_version\":%s,\"request_port\":%u,\"running_app\":%s,\"running_app_titleid\":%s}",
			addr, state, chiaki_discovery_host_is_ps5(host) ? "true" : "false", name, type, id,
			ver, (unsigned)host->host_request_port, app, title);
		snprintf(res->addrs[res->count], sizeof(res->addrs[0]), "%s", host->host_addr);
		res->entries[res->count++] = entry;
	}
	pthread_mutex_unlock(&res->mutex);
}

static int cmd_discover(ChiakiLog *log, int argc, char **argv)
{
	const char *host = "255.255.255.255";
	double timeout = 2.0;
	static struct option opts[] = {
		{ "host", required_argument, NULL, 'h' },
		{ "timeout", required_argument, NULL, 't' },
		{ 0 }
	};
	int c;
	while((c = getopt_long(argc, argv, "h:t:", opts, NULL)) != -1)
	{
		switch(c)
		{
			case 'h': host = optarg; break;
			case 't': timeout = atof(optarg); break;
			default: usage(); return 2;
		}
	}
	if(timeout <= 0 || timeout > 30)
		timeout = 2.0;

	struct addrinfo hints = { 0 }, *ais = NULL;
	hints.ai_family = AF_INET;
	hints.ai_socktype = SOCK_DGRAM;
	if(getaddrinfo(host, NULL, &hints, &ais) != 0 || !ais)
	{
		CHIAKI_LOGE(log, "Cannot resolve %s", host);
		printf("{\"ok\":false,\"error\":\"cannot resolve host\"}\n");
		return 1;
	}
	struct sockaddr_in addr;
	memcpy(&addr, ais->ai_addr, sizeof(addr));
	freeaddrinfo(ais);
	addr.sin_port = htons(CHIAKI_DISCOVERY_PORT_PS5);

	ChiakiDiscovery discovery;
	if(chiaki_discovery_init(&discovery, log, AF_INET) != CHIAKI_ERR_SUCCESS)
	{
		printf("{\"ok\":false,\"error\":\"discovery init failed\"}\n");
		return 1;
	}

	DiscoverResult res = { 0 };
	pthread_mutex_init(&res.mutex, NULL);

	ChiakiDiscoveryThread thread;
	if(chiaki_discovery_thread_start(&thread, &discovery, discover_cb, &res) != CHIAKI_ERR_SUCCESS)
	{
		chiaki_discovery_fini(&discovery);
		printf("{\"ok\":false,\"error\":\"discovery thread failed\"}\n");
		return 1;
	}

	ChiakiDiscoveryPacket packet = { 0 };
	packet.cmd = CHIAKI_DISCOVERY_CMD_SRCH;
	packet.protocol_version = CHIAKI_DISCOVERY_PROTOCOL_VERSION_PS5;

	// send a few times, UDP is lossy and consoles in rest mode answer slowly
	uint64_t deadline = now_us() + (uint64_t)(timeout * 1e6);
	for(int i = 0; now_us() < deadline; i++)
	{
		if(i < 3)
		{
			ChiakiErrorCode err = chiaki_discovery_send(&discovery, &packet, (struct sockaddr *)&addr, sizeof(addr));
			if(err != CHIAKI_ERR_SUCCESS)
				CHIAKI_LOGW(log, "Failed to send discovery packet: %s", chiaki_error_string(err));
		}
		usleep(250000);
	}

	chiaki_discovery_thread_stop(&thread);
	chiaki_discovery_fini(&discovery);

	pthread_mutex_lock(&res.mutex);
	printf("{\"ok\":true,\"hosts\":[");
	for(size_t i = 0; i < res.count; i++)
	{
		printf("%s%s", i ? "," : "", res.entries[i]);
		free(res.entries[i]);
	}
	printf("]}\n");
	pthread_mutex_unlock(&res.mutex);
	fflush(stdout);
	return 0;
}

/* -------------------------------------------------------------------------- */
/* wakeup                                                                      */
/* -------------------------------------------------------------------------- */

/** regist_key as stored by us is the hex of the 16 raw bytes; the wakeup credential is
 *  the leading ASCII part of those bytes parsed as hex (same as chiaki-ng's GUI). */
int regist_key_from_hex(const char *hex, char out[CHIAKI_SESSION_AUTH_SIZE])
{
	memset(out, 0, CHIAKI_SESSION_AUTH_SIZE);
	int n = hex_decode(hex, (uint8_t *)out, CHIAKI_SESSION_AUTH_SIZE);
	return n < 0 ? -1 : 0;
}

static int cmd_wakeup(ChiakiLog *log, int argc, char **argv)
{
	const char *host = NULL, *key_hex = NULL;
	static struct option opts[] = {
		{ "host", required_argument, NULL, 'h' },
		{ "regist-key", required_argument, NULL, 'r' },
		{ 0 }
	};
	int c;
	while((c = getopt_long(argc, argv, "h:r:", opts, NULL)) != -1)
	{
		switch(c)
		{
			case 'h': host = optarg; break;
			case 'r': key_hex = optarg; break;
			default: usage(); return 2;
		}
	}
	if(!host || !key_hex)
	{
		usage();
		return 2;
	}

	char key[CHIAKI_SESSION_AUTH_SIZE + 1] = { 0 };
	if(regist_key_from_hex(key_hex, key) < 0)
	{
		printf("{\"ok\":false,\"error\":\"invalid regist key\"}\n");
		return 1;
	}
	key[CHIAKI_SESSION_AUTH_SIZE] = '\0';
	if(strlen(key) == 0 || strlen(key) > 8)
	{
		printf("{\"ok\":false,\"error\":\"regist key has unexpected format\"}\n");
		return 1;
	}
	char *end = NULL;
	uint64_t credential = strtoull(key, &end, 16);
	if(!end || *end)
	{
		printf("{\"ok\":false,\"error\":\"regist key is not hex\"}\n");
		return 1;
	}

	ChiakiErrorCode err = chiaki_discovery_wakeup(log, NULL, host, credential, true);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		char e[128];
		json_escape(e, sizeof(e), chiaki_error_string(err));
		printf("{\"ok\":false,\"error\":%s}\n", e);
		return 1;
	}
	printf("{\"ok\":true}\n");
	return 0;
}

/* -------------------------------------------------------------------------- */
/* register                                                                    */
/* -------------------------------------------------------------------------- */

typedef struct
{
	pthread_mutex_t mutex;
	pthread_cond_t cond;
	bool done;
	bool success;
	ChiakiRegisteredHost host;
} RegistResult;

static void regist_cb(ChiakiRegistEvent *event, void *user)
{
	RegistResult *res = user;
	pthread_mutex_lock(&res->mutex);
	res->done = true;
	res->success = event->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_SUCCESS;
	if(res->success && event->registered_host)
		res->host = *event->registered_host;
	pthread_cond_signal(&res->cond);
	pthread_mutex_unlock(&res->mutex);
}

static int cmd_register(ChiakiLog *log, int argc, char **argv)
{
	const char *host = NULL, *account_b64 = NULL, *pin_str = NULL;
	bool broadcast = false;
	static struct option opts[] = {
		{ "host", required_argument, NULL, 'h' },
		{ "account-id", required_argument, NULL, 'a' },
		{ "pin", required_argument, NULL, 'p' },
		{ "broadcast", no_argument, NULL, 'b' },
		{ 0 }
	};
	int c;
	while((c = getopt_long(argc, argv, "h:a:p:b", opts, NULL)) != -1)
	{
		switch(c)
		{
			case 'h': host = optarg; break;
			case 'a': account_b64 = optarg; break;
			case 'p': pin_str = optarg; break;
			case 'b': broadcast = true; break;
			default: usage(); return 2;
		}
	}
	if(!host || !account_b64 || !pin_str)
	{
		usage();
		return 2;
	}

	if(strlen(pin_str) != 8 || strspn(pin_str, "0123456789") != 8)
	{
		printf("{\"ok\":false,\"error\":\"PIN must be exactly 8 digits\"}\n");
		return 1;
	}

	ChiakiRegistInfo info = { 0 };
	size_t account_size = sizeof(info.psn_account_id);
	if(chiaki_base64_decode(account_b64, strlen(account_b64), info.psn_account_id, &account_size) != CHIAKI_ERR_SUCCESS
		|| account_size != CHIAKI_PSN_ACCOUNT_ID_SIZE)
	{
		printf("{\"ok\":false,\"error\":\"PSN Account-ID must be 8 bytes encoded as Base64\"}\n");
		return 1;
	}

	info.target = CHIAKI_TARGET_PS5_1;
	info.host = host;
	info.broadcast = broadcast;
	info.psn_online_id = NULL;
	info.pin = (uint32_t)strtoul(pin_str, NULL, 10);
	info.console_pin = 0;
	info.holepunch_info = NULL;
	info.rudp = NULL;

	RegistResult res = { 0 };
	pthread_mutex_init(&res.mutex, NULL);
	pthread_cond_init(&res.cond, NULL);

	ChiakiRegist regist;
	ChiakiErrorCode err = chiaki_regist_start(&regist, log, &info, regist_cb, &res);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		char e[128];
		json_escape(e, sizeof(e), chiaki_error_string(err));
		printf("{\"ok\":false,\"error\":%s}\n", e);
		return 1;
	}

	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	ts.tv_sec += 30;
	pthread_mutex_lock(&res.mutex);
	while(!res.done)
	{
		if(pthread_cond_timedwait(&res.cond, &res.mutex, &ts) != 0)
			break;
	}
	bool done = res.done, success = res.success;
	ChiakiRegisteredHost rh = res.host;
	pthread_mutex_unlock(&res.mutex);

	if(!done)
		chiaki_regist_stop(&regist);
	chiaki_regist_fini(&regist);

	if(!done)
	{
		printf("{\"ok\":false,\"error\":\"registration timed out\"}\n");
		return 1;
	}
	if(!success)
	{
		printf("{\"ok\":false,\"error\":\"registration failed (wrong PIN, wrong Account-ID, or console not in pairing mode)\"}\n");
		return 1;
	}

	char regist_key_hex[CHIAKI_SESSION_AUTH_SIZE * 2 + 1];
	char rp_key_hex[sizeof(rh.rp_key) * 2 + 1];
	char mac_hex[sizeof(rh.server_mac) * 2 + 1];
	char nickname[128];
	hex_encode((const uint8_t *)rh.rp_regist_key, sizeof(rh.rp_regist_key), regist_key_hex);
	hex_encode(rh.rp_key, sizeof(rh.rp_key), rp_key_hex);
	hex_encode(rh.server_mac, sizeof(rh.server_mac), mac_hex);
	rh.server_nickname[sizeof(rh.server_nickname) - 1] = '\0';
	json_escape(nickname, sizeof(nickname), rh.server_nickname);

	printf("{\"ok\":true,\"regist_key\":\"%s\",\"rp_key\":\"%s\",\"rp_key_type\":%u,"
		"\"server_mac\":\"%s\",\"server_nickname\":%s,\"target\":%d}\n",
		regist_key_hex, rp_key_hex, (unsigned)rh.rp_key_type, mac_hex, nickname, (int)rh.target);
	fflush(stdout);
	return 0;
}

/* -------------------------------------------------------------------------- */

int main(int argc, char **argv)
{
	int argi = 1;
	while(argi < argc && argv[argi][0] == '-')
	{
		if(strcmp(argv[argi], "-v") == 0 || strcmp(argv[argi], "--verbose") == 0)
			verbose = true;
		else if(strcmp(argv[argi], "--help") == 0 || strcmp(argv[argi], "-h") == 0)
		{
			usage();
			return 0;
		}
		argi++;
	}
	if(argi >= argc)
	{
		usage();
		return 2;
	}

	ChiakiErrorCode err = chiaki_lib_init();
	if(err != CHIAKI_ERR_SUCCESS)
	{
		fprintf(stderr, "chiaki_lib_init failed: %s\n", chiaki_error_string(err));
		return 1;
	}

	ChiakiLog log;
	bridge_log_init(&log, verbose);

	const char *cmd = argv[argi];
	int sub_argc = argc - argi;
	char **sub_argv = argv + argi;
	optind = 1;

	if(strcmp(cmd, "discover") == 0)
		return cmd_discover(&log, sub_argc, sub_argv);
	if(strcmp(cmd, "wakeup") == 0)
		return cmd_wakeup(&log, sub_argc, sub_argv);
	if(strcmp(cmd, "register") == 0)
		return cmd_register(&log, sub_argc, sub_argv);
	if(strcmp(cmd, "stream") == 0)
		return cmd_stream(&log, sub_argc, sub_argv);
	if(strcmp(cmd, "mux-test") == 0)
		return cmd_mux_test(&log, sub_argc, sub_argv);

	usage();
	return 2;
}

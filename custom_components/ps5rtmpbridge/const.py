"""Constants for the PS5 RTMP Bridge integration."""

from __future__ import annotations

from typing import Final

DOMAIN: Final = "ps5rtmpbridge"

CONF_API_TOKEN: Final = "api_token"

DEFAULT_PORT: Final = 8088
DEFAULT_SCAN_INTERVAL: Final = 10  # seconds
MIN_SCAN_INTERVAL: Final = 2
MAX_SCAN_INTERVAL: Final = 300

PIPELINE_STATES: Final = ["idle", "waking", "connecting", "streaming", "reconnecting", "stopping", "error"]
CONSOLE_STATES: Final = ["unknown", "ready", "standby", "unreachable"]

# Pipeline states in which the bridge is trying to stream (the "Stream" switch is on)
ACTIVE_STATES: Final = {"waking", "connecting", "streaming", "reconnecting"}

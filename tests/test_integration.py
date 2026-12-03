"""Config flow and entity tests (HTTP mocked with aioclient_mock)."""

from __future__ import annotations

import time
from http import HTTPStatus

import pytest
from homeassistant import config_entries
from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_PORT, CONF_SSL, CONF_VERIFY_SSL
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import HomeAssistantError
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.ps5rtmpbridge.const import CONF_API_TOKEN, DOMAIN

BASE = "http://192.168.1.10:8088"
NOW_MS = int(time.time() * 1000)

STATUS = {
    "state": "streaming",
    "error": None,
    "since": NOW_MS,
    "console": {
        "host": "192.168.1.20",
        "name": "PS5-Wohnzimmer",
        "registered": True,
        "reachability": "ready",
        "lastSeen": NOW_MS,
        "runningApp": "Astro Bot",
        "systemVersion": "25.02-11.00.00",
    },
    "session": {
        "active": True, "connected": True, "connectedSince": NOW_MS - 60_000, "codec": "h264",
        "width": 1920, "height": 1080, "fps": 59.9, "kbps": 14800, "frames": 3600, "framesLost": 2, "fecFailures": 0,
    },
    "output": {
        "running": True, "connected": True, "connectedSince": NOW_MS - 55_000, "fps": 60, "kbps": 15020,
        "dropFrames": 3, "dupFrames": 0, "speed": 1, "restarts": 0, "targets": [
            {"id": "t1", "name": "Twitch", "platform": "twitch", "url": "rtmps://ingest.global-contribute.live-video.net/app/li…",
             "state": "live", "since": NOW_MS - 55_000, "kbps": 6000, "restarts": 0, "error": None, "nextAt": None},
            {"id": "t2", "name": "Instagram", "platform": "instagram", "url": "rtmps://example.invalid:443/rtmp/17…",
             "state": "retrying", "since": None, "kbps": 0, "restarts": 2, "error": "Connection refused", "nextAt": NOW_MS + 4000},
        ],
    },
    "reconnect": {"attempt": 0, "nextAt": None, "reason": None},
    "viewers": {
        "enabled": True, "ok": True, "error": None, "channelId": "4b1d7a2e-0c3f-4e8a-9d61-2f5b8c9e0a11", "channelName": "PS5 Live",
        "count": 3, "byProtocol": {"hls": 2, "rtmp": 1, "srt": 0}, "bandwidthKbit": 45000, "updatedAt": NOW_MS,
    },
}

USER_INPUT = {CONF_HOST: "192.168.1.10", CONF_PORT: 8088, CONF_SSL: False, CONF_VERIFY_SSL: True, CONF_API_TOKEN: "tok"}


def _mock_ok(aioclient_mock: AiohttpClientMocker, status: dict = STATUS) -> None:
    aioclient_mock.get(f"{BASE}/api/health", json={"ok": True, "state": status["state"], "uptime": 5})
    aioclient_mock.get(f"{BASE}/api/status", json=status)


async def _setup(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> MockConfigEntry:
    _mock_ok(aioclient_mock)
    entry = MockConfigEntry(domain=DOMAIN, title="PS5-Wohnzimmer", unique_id="192.168.1.10:8088", data=USER_INPUT)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


async def test_user_flow_creates_entry(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    _mock_ok(aioclient_mock)
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {**USER_INPUT, CONF_HOST: " http://192.168.1.10/ "})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "PS5-Wohnzimmer"
    assert result["data"][CONF_HOST] == "192.168.1.10"
    assert result["data"][CONF_API_TOKEN] == "tok"
    assert CONF_PASSWORD not in result["data"]
    # the bearer token was sent
    status_calls = [c for c in aioclient_mock.mock_calls if str(c[1]).endswith("/api/status")]
    assert status_calls and status_calls[0][3]["Authorization"] == "Bearer tok"


async def test_user_flow_invalid_auth(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(f"{BASE}/api/health", json={"ok": True, "state": "idle", "uptime": 5})
    aioclient_mock.get(f"{BASE}/api/status", status=HTTPStatus.UNAUTHORIZED, json={"error": "unauthorized"})
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], USER_INPUT)
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "invalid_auth"}


async def test_user_flow_cannot_connect(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(f"{BASE}/api/health", exc=TimeoutError())
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], USER_INPUT)
    assert result["errors"] == {"base": "cannot_connect"}


async def test_password_login(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    """With a password the client logs in after a 401 and retries."""
    aioclient_mock.get(f"{BASE}/api/health", json={"ok": True, "state": "idle", "uptime": 5})
    aioclient_mock.post(f"{BASE}/api/login", json={"ok": True})
    aioclient_mock.get(f"{BASE}/api/status", status=HTTPStatus.UNAUTHORIZED, json={"error": "unauthorized"})
    from custom_components.ps5rtmpbridge import create_client
    from custom_components.ps5rtmpbridge.api import InvalidAuth

    client = create_client(hass, {CONF_HOST: "192.168.1.10", CONF_PORT: 8088, CONF_PASSWORD: "pw"})
    with pytest.raises(InvalidAuth):
        await client.status()
    urls = [str(c[1]) for c in aioclient_mock.mock_calls]
    assert urls == [f"{BASE}/api/status", f"{BASE}/api/login", f"{BASE}/api/status"]
    assert aioclient_mock.mock_calls[1][2] == {"password": "pw"}


async def test_duplicate_aborts(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    await _setup(hass, aioclient_mock)
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], USER_INPUT)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


async def test_entities(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    await _setup(hass, aioclient_mock)
    states = {s.entity_id: s for s in hass.states.async_all() if "ps5" in s.entity_id}
    for eid in sorted(states):
        print(eid, states[eid].state, states[eid].attributes.get("unit_of_measurement"))

    assert hass.states.get("sensor.ps5_wohnzimmer_state").state == "streaming"
    assert hass.states.get("sensor.ps5_wohnzimmer_ps5").state == "ready"
    assert hass.states.get("sensor.ps5_wohnzimmer_running_app").state == "Astro Bot"
    bitrate = hass.states.get("sensor.ps5_wohnzimmer_rtmp_bitrate")
    assert float(bitrate.state) == pytest.approx(15.02)
    assert bitrate.attributes["unit_of_measurement"] == "Mbit/s"
    assert hass.states.get("sensor.ps5_wohnzimmer_resolution").state == "1920x1080"
    assert hass.states.get("sensor.ps5_wohnzimmer_dropped_frames").state == "3"
    assert hass.states.get("binary_sensor.ps5_wohnzimmer_rtmp").state == "on"
    assert hass.states.get("binary_sensor.ps5_wohnzimmer_remote_play").state == "on"
    assert hass.states.get("binary_sensor.ps5_wohnzimmer_problem").state == "off"
    assert hass.states.get("switch.ps5_wohnzimmer_stream").state == "on"
    assert hass.states.get("button.ps5_wohnzimmer_wake_ps5") is not None
    assert hass.states.get("button.ps5_wohnzimmer_restart_stream") is not None
    assert hass.states.get("button.ps5_wohnzimmer_restart_rtmp_output") is not None
    assert hass.states.get("sensor.ps5_wohnzimmer_streaming_since").state.startswith("20")
    viewers = hass.states.get("sensor.ps5_wohnzimmer_viewers")
    assert viewers.state == "3"
    assert viewers.attributes["unit_of_measurement"] == "viewers"
    assert viewers.attributes["channel"] == "PS5 Live"
    assert viewers.attributes["hls"] == 2

    live = hass.states.get("sensor.ps5_wohnzimmer_live_targets")
    assert live.state == "1"
    assert live.attributes["total"] == 2
    assert live.attributes["targets"][1] == {"name": "Instagram", "platform": "instagram", "state": "retrying", "error": "Connection refused"}


async def test_viewers_unknown_when_not_configured(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    status = {k: v for k, v in STATUS.items() if k != "viewers"}  # older bridge without the field
    _mock_ok(aioclient_mock, status)
    entry = MockConfigEntry(domain=DOMAIN, title="PS5-Wohnzimmer", unique_id="192.168.1.10:8088", data=USER_INPUT)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert hass.states.get("sensor.ps5_wohnzimmer_viewers").state == "unknown"


async def test_controls(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    await _setup(hass, aioclient_mock)
    aioclient_mock.post(f"{BASE}/api/stream/stop", json={"ok": True})
    aioclient_mock.post(f"{BASE}/api/stream/start", json={"ok": True})
    aioclient_mock.post(f"{BASE}/api/wake", status=HTTPStatus.BAD_REQUEST, json={"error": "PS5 is not paired yet"})
    aioclient_mock.post(f"{BASE}/api/stream/restart-output", json={"ok": True})

    await hass.services.async_call("switch", "turn_off", {"entity_id": "switch.ps5_wohnzimmer_stream"}, blocking=True)
    await hass.services.async_call("switch", "turn_on", {"entity_id": "switch.ps5_wohnzimmer_stream"}, blocking=True)
    await hass.services.async_call("button", "press", {"entity_id": "button.ps5_wohnzimmer_restart_rtmp_output"}, blocking=True)
    with pytest.raises(HomeAssistantError, match="not paired"):
        await hass.services.async_call("button", "press", {"entity_id": "button.ps5_wohnzimmer_wake_ps5"}, blocking=True)

    posted = [str(c[1]).removeprefix(BASE) for c in aioclient_mock.mock_calls if c[0] == "POST"]
    assert posted == ["/api/stream/stop", "/api/stream/start", "/api/stream/restart-output", "/api/wake"]


async def test_auth_failure_starts_reauth(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(f"{BASE}/api/status", status=HTTPStatus.UNAUTHORIZED, json={"error": "unauthorized"})
    entry = MockConfigEntry(domain=DOMAIN, title="PS5", unique_id="192.168.1.10:8088", data=USER_INPUT)
    entry.add_to_hass(hass)
    assert not await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    flows = hass.config_entries.flow.async_progress()
    assert [f["context"]["source"] for f in flows] == ["reauth"]

    aioclient_mock.clear_requests()
    _mock_ok(aioclient_mock)
    result = await hass.config_entries.flow.async_configure(flows[0]["flow_id"], {CONF_API_TOKEN: "new"})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert entry.data[CONF_API_TOKEN] == "new"


async def test_options_flow(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    entry = await _setup(hass, aioclient_mock)
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"scan_interval": 30})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done()
    assert entry.runtime_data.update_interval.total_seconds() == 30


async def test_diagnostics_redacts(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    entry = await _setup(hass, aioclient_mock)
    from custom_components.ps5rtmpbridge.diagnostics import async_get_config_entry_diagnostics

    diag = await async_get_config_entry_diagnostics(hass, entry)
    assert diag["entry"][CONF_API_TOKEN] == "**REDACTED**"
    assert diag["status"]["state"] == "streaming"

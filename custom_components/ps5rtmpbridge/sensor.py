"""Sensors for PS5 RTMP Bridge."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import EntityCategory, UnitOfDataRate
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import CONSOLE_STATES, PIPELINE_STATES
from .coordinator import BridgeConfigEntry
from .entity import BridgeEntity, dig

PARALLEL_UPDATES = 0


def _ts(ms: Any) -> datetime | None:
    if isinstance(ms, (int, float)) and ms > 0:
        return datetime.fromtimestamp(ms / 1000, tz=UTC)
    return None


def _num(v: Any) -> float | None:
    return v if isinstance(v, (int, float)) else None


def _enum(v: Any, options: list[str]) -> str | None:
    return v if v in options else None


def _resolution(d: dict[str, Any]) -> str | None:
    w, h = dig(d, "session", "width"), dig(d, "session", "height")
    if dig(d, "session", "active") and w and h:
        return f"{w}x{h}"
    return None


def _state_attrs(d: dict[str, Any]) -> dict[str, Any]:
    nxt = dig(d, "reconnect", "nextAt")
    return {
        "error": d.get("error"),
        "reconnect_attempt": dig(d, "reconnect", "attempt"),
        "reconnect_reason": dig(d, "reconnect", "reason"),
        "next_reconnect": _ts(nxt).isoformat() if _ts(nxt) else None,
    }


def _viewers(d: dict[str, Any]) -> int | None:
    v = d.get("viewers") or {}
    if v.get("enabled") and v.get("ok") and isinstance(v.get("count"), int):
        return v["count"]
    return None


def _viewer_attrs(d: dict[str, Any]) -> dict[str, Any]:
    v = d.get("viewers") or {}
    by = v.get("byProtocol") or {}
    return {
        "channel": v.get("channelName") or v.get("channelId") or None,
        "hls": by.get("hls"),
        "rtmp": by.get("rtmp"),
        "srt": by.get("srt"),
        "bandwidth_kbit": v.get("bandwidthKbit"),
        "error": v.get("error"),
    }


def _targets(d: dict[str, Any]) -> list[dict[str, Any]]:
    t = dig(d, "output", "targets")
    return [x for x in t if isinstance(x, dict)] if isinstance(t, list) else []


def _live_targets(d: dict[str, Any]) -> int | None:
    targets = _targets(d)
    if any("state" not in t for t in targets):
        return None  # bridge without multistreaming
    return sum(1 for t in targets if t.get("state") == "live")


def _target_attrs(d: dict[str, Any]) -> dict[str, Any]:
    targets = _targets(d)
    return {
        "total": len(targets),
        "targets": [
            {"name": t.get("name"), "platform": t.get("platform"), "state": t.get("state"), "error": t.get("error")}
            for t in targets
        ],
    }


@dataclass(frozen=True, kw_only=True)
class BridgeSensorDescription(SensorEntityDescription):
    value_fn: Callable[[dict[str, Any]], Any]
    attrs_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None


SENSORS: tuple[BridgeSensorDescription, ...] = (
    BridgeSensorDescription(
        key="state",
        translation_key="state",
        device_class=SensorDeviceClass.ENUM,
        options=PIPELINE_STATES,
        value_fn=lambda d: _enum(d.get("state"), PIPELINE_STATES),
        attrs_fn=_state_attrs,
    ),
    BridgeSensorDescription(
        key="console_state",
        translation_key="console_state",
        device_class=SensorDeviceClass.ENUM,
        options=CONSOLE_STATES,
        value_fn=lambda d: _enum(dig(d, "console", "reachability"), CONSOLE_STATES),
    ),
    BridgeSensorDescription(
        key="running_app",
        translation_key="running_app",
        value_fn=lambda d: dig(d, "console", "runningApp") or None,
    ),
    BridgeSensorDescription(
        key="viewers",
        translation_key="viewers",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=_viewers,
        attrs_fn=_viewer_attrs,
    ),
    BridgeSensorDescription(
        key="live_targets",
        translation_key="live_targets",
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=_live_targets,
        attrs_fn=_target_attrs,
    ),
    BridgeSensorDescription(
        key="output_bitrate",
        translation_key="output_bitrate",
        device_class=SensorDeviceClass.DATA_RATE,
        native_unit_of_measurement=UnitOfDataRate.KILOBITS_PER_SECOND,
        suggested_unit_of_measurement=UnitOfDataRate.MEGABITS_PER_SECOND,
        suggested_display_precision=1,
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: _num(dig(d, "output", "kbps")),
    ),
    BridgeSensorDescription(
        key="output_fps",
        translation_key="output_fps",
        native_unit_of_measurement="fps",
        suggested_display_precision=0,
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: _num(dig(d, "output", "fps")),
    ),
    BridgeSensorDescription(
        key="remote_play_bitrate",
        translation_key="remote_play_bitrate",
        device_class=SensorDeviceClass.DATA_RATE,
        native_unit_of_measurement=UnitOfDataRate.KILOBITS_PER_SECOND,
        suggested_unit_of_measurement=UnitOfDataRate.MEGABITS_PER_SECOND,
        suggested_display_precision=1,
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: _num(dig(d, "session", "kbps")),
    ),
    BridgeSensorDescription(
        key="remote_play_fps",
        translation_key="remote_play_fps",
        native_unit_of_measurement="fps",
        suggested_display_precision=0,
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: _num(dig(d, "session", "fps")),
    ),
    BridgeSensorDescription(
        key="resolution",
        translation_key="resolution",
        value_fn=_resolution,
    ),
    BridgeSensorDescription(
        key="dropped_frames",
        translation_key="dropped_frames",
        state_class=SensorStateClass.TOTAL_INCREASING,
        value_fn=lambda d: _num(dig(d, "output", "dropFrames")),
    ),
    BridgeSensorDescription(
        key="frames_lost",
        translation_key="frames_lost",
        state_class=SensorStateClass.TOTAL_INCREASING,
        value_fn=lambda d: _num(dig(d, "session", "framesLost")),
    ),
    BridgeSensorDescription(
        key="streaming_since",
        translation_key="streaming_since",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda d: _ts(dig(d, "output", "connectedSince")),
    ),
    BridgeSensorDescription(
        key="remote_play_since",
        translation_key="remote_play_since",
        device_class=SensorDeviceClass.TIMESTAMP,
        value_fn=lambda d: _ts(dig(d, "session", "connectedSince")),
    ),
    BridgeSensorDescription(
        key="codec",
        translation_key="codec",
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: dig(d, "session", "codec") or None,
    ),
    BridgeSensorDescription(
        key="output_restarts",
        translation_key="output_restarts",
        entity_category=EntityCategory.DIAGNOSTIC,
        state_class=SensorStateClass.TOTAL_INCREASING,
        value_fn=lambda d: _num(dig(d, "output", "restarts")),
    ),
    BridgeSensorDescription(
        key="reconnect_attempt",
        translation_key="reconnect_attempt",
        entity_category=EntityCategory.DIAGNOSTIC,
        state_class=SensorStateClass.MEASUREMENT,
        value_fn=lambda d: _num(dig(d, "reconnect", "attempt")),
    ),
    BridgeSensorDescription(
        key="system_version",
        translation_key="system_version",
        entity_category=EntityCategory.DIAGNOSTIC,
        entity_registry_enabled_default=False,
        value_fn=lambda d: dig(d, "console", "systemVersion") or None,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: BridgeConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    async_add_entities(BridgeSensor(coordinator, desc) for desc in SENSORS)


class BridgeSensor(BridgeEntity, SensorEntity):
    entity_description: BridgeSensorDescription

    def __init__(self, coordinator, description: BridgeSensorDescription) -> None:
        super().__init__(coordinator, description.key)
        self.entity_description = description

    @property
    def native_value(self) -> Any:
        return self.entity_description.value_fn(self.coordinator.data or {})

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        fn = self.entity_description.attrs_fn
        return fn(self.coordinator.data or {}) if fn else None

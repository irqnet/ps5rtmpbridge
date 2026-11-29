"""Binary sensors for PS5 RTMP Bridge."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import BridgeConfigEntry
from .entity import BridgeEntity, dig

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class BridgeBinarySensorDescription(BinarySensorEntityDescription):
    value_fn: Callable[[dict[str, Any]], bool | None]
    attrs_fn: Callable[[dict[str, Any]], dict[str, Any]] | None = None


BINARY_SENSORS: tuple[BridgeBinarySensorDescription, ...] = (
    BridgeBinarySensorDescription(
        key="rtmp_connected",
        translation_key="rtmp_connected",
        device_class=BinarySensorDeviceClass.CONNECTIVITY,
        value_fn=lambda d: bool(dig(d, "output", "connected")),
    ),
    BridgeBinarySensorDescription(
        key="remote_play_connected",
        translation_key="remote_play_connected",
        device_class=BinarySensorDeviceClass.CONNECTIVITY,
        value_fn=lambda d: bool(dig(d, "session", "connected")),
    ),
    BridgeBinarySensorDescription(
        key="problem",
        translation_key="problem",
        device_class=BinarySensorDeviceClass.PROBLEM,
        value_fn=lambda d: d.get("state") == "error",
        attrs_fn=lambda d: {"error": d.get("error")},
    ),
    BridgeBinarySensorDescription(
        key="paired",
        translation_key="paired",
        entity_category=EntityCategory.DIAGNOSTIC,
        value_fn=lambda d: bool(dig(d, "console", "registered")),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: BridgeConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    async_add_entities(BridgeBinarySensor(coordinator, desc) for desc in BINARY_SENSORS)


class BridgeBinarySensor(BridgeEntity, BinarySensorEntity):
    entity_description: BridgeBinarySensorDescription

    def __init__(self, coordinator, description: BridgeBinarySensorDescription) -> None:
        super().__init__(coordinator, description.key)
        self.entity_description = description

    @property
    def is_on(self) -> bool | None:
        return self.entity_description.value_fn(self.coordinator.data or {})

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        fn = self.entity_description.attrs_fn
        return fn(self.coordinator.data or {}) if fn else None

"""Stream on/off switch for PS5 RTMP Bridge."""

from __future__ import annotations

from typing import Any

from homeassistant.components.switch import SwitchEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import ACTIVE_STATES
from .coordinator import BridgeConfigEntry
from .entity import BridgeEntity

PARALLEL_UPDATES = 1


async def async_setup_entry(
    hass: HomeAssistant, entry: BridgeConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    async_add_entities([BridgeStreamSwitch(entry.runtime_data)])


class BridgeStreamSwitch(BridgeEntity, SwitchEntity):
    """On while the bridge is streaming or trying to (waking, connecting, reconnecting)."""

    _attr_translation_key = "stream"

    def __init__(self, coordinator) -> None:
        super().__init__(coordinator, "stream")

    @property
    def is_on(self) -> bool:
        return (self.coordinator.data or {}).get("state") in ACTIVE_STATES

    async def async_turn_on(self, **kwargs: Any) -> None:
        await self._call(self.coordinator.client.start)

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self._call(self.coordinator.client.stop)

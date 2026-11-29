"""Buttons for PS5 RTMP Bridge."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.button import ButtonDeviceClass, ButtonEntity, ButtonEntityDescription
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .api import BridgeClient
from .coordinator import BridgeConfigEntry
from .entity import BridgeEntity

PARALLEL_UPDATES = 1


@dataclass(frozen=True, kw_only=True)
class BridgeButtonDescription(ButtonEntityDescription):
    press_fn: Callable[[BridgeClient], Awaitable[Any]]


BUTTONS: tuple[BridgeButtonDescription, ...] = (
    BridgeButtonDescription(key="wake", translation_key="wake", press_fn=lambda c: c.wake()),
    BridgeButtonDescription(
        key="restart",
        translation_key="restart",
        device_class=ButtonDeviceClass.RESTART,
        press_fn=lambda c: c.restart(),
    ),
    BridgeButtonDescription(key="restart_output", translation_key="restart_output", press_fn=lambda c: c.restart_output()),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: BridgeConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    coordinator = entry.runtime_data
    async_add_entities(BridgeButton(coordinator, desc) for desc in BUTTONS)


class BridgeButton(BridgeEntity, ButtonEntity):
    entity_description: BridgeButtonDescription

    def __init__(self, coordinator, description: BridgeButtonDescription) -> None:
        super().__init__(coordinator, description.key)
        self.entity_description = description

    async def async_press(self) -> None:
        client = self.coordinator.client
        await self._call(lambda: self.entity_description.press_fn(client))

"""Base entity for PS5 RTMP Bridge."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .api import BridgeError
from .const import DOMAIN
from .coordinator import BridgeCoordinator


class BridgeEntity(CoordinatorEntity[BridgeCoordinator]):
    """An entity belonging to one bridge device."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: BridgeCoordinator, key: str) -> None:
        super().__init__(coordinator)
        entry = coordinator.config_entry
        self._attr_unique_id = f"{entry.entry_id}_{key}"
        console = (coordinator.data or {}).get("console") or {}
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            name=entry.title,
            manufacturer="ps5rtmpbridge",
            model="PS5 Remote Play to RTMP bridge",
            configuration_url=str(coordinator.client.base_url),
            sw_version=console.get("systemVersion") or None,
        )

    async def _call(self, action: Callable[[], Awaitable[Any]]) -> None:
        """Run a bridge action, surface its error, then refresh."""
        try:
            await action()
        except BridgeError as err:
            raise HomeAssistantError(f"PS5 RTMP Bridge: {err}") from err
        finally:
            await self.coordinator.async_request_refresh()


def dig(data: dict[str, Any] | None, *path: str) -> Any:
    """data["a"]["b"] that tolerates missing keys."""
    cur: Any = data
    for key in path:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    return cur

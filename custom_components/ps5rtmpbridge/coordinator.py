"""Polls the bridge status."""

from __future__ import annotations

from datetime import timedelta
import logging
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import BridgeClient, BridgeError, InvalidAuth
from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

type BridgeConfigEntry = ConfigEntry[BridgeCoordinator]


class BridgeCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """Fetches /api/status on an interval."""

    config_entry: BridgeConfigEntry

    def __init__(self, hass: HomeAssistant, entry: BridgeConfigEntry, client: BridgeClient, interval: int) -> None:
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=timedelta(seconds=interval),
        )
        self.client = client

    async def _async_update_data(self) -> dict[str, Any]:
        try:
            return await self.client.status()
        except InvalidAuth as err:
            raise ConfigEntryAuthFailed(str(err)) from err
        except BridgeError as err:
            raise UpdateFailed(str(err)) from err

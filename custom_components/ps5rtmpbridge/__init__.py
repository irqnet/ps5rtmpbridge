"""The PS5 RTMP Bridge integration."""

from __future__ import annotations

import aiohttp

from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_PORT, CONF_SCAN_INTERVAL, CONF_SSL, CONF_VERIFY_SSL, Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_create_clientsession

from .api import BridgeClient
from .const import CONF_API_TOKEN, DEFAULT_SCAN_INTERVAL
from .coordinator import BridgeConfigEntry, BridgeCoordinator

PLATFORMS: list[Platform] = [Platform.BINARY_SENSOR, Platform.BUTTON, Platform.SENSOR, Platform.SWITCH]


def create_client(hass: HomeAssistant, data: dict) -> BridgeClient:
    """Build an API client from config entry data."""
    session = async_create_clientsession(
        hass,
        verify_ssl=data.get(CONF_VERIFY_SSL, True),
        # the bridge is usually addressed by IP; aiohttp ignores cookies for IPs unless unsafe
        cookie_jar=aiohttp.CookieJar(unsafe=True),
    )
    return BridgeClient(
        session,
        data[CONF_HOST],
        data[CONF_PORT],
        ssl=data.get(CONF_SSL, False),
        api_token=data.get(CONF_API_TOKEN),
        password=data.get(CONF_PASSWORD),
    )


async def async_setup_entry(hass: HomeAssistant, entry: BridgeConfigEntry) -> bool:
    """Set up PS5 RTMP Bridge from a config entry."""
    client = create_client(hass, dict(entry.data))
    coordinator = BridgeCoordinator(hass, entry, client, entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL))
    await coordinator.async_config_entry_first_refresh()
    entry.runtime_data = coordinator

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    return True


async def _async_options_updated(hass: HomeAssistant, entry: BridgeConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: BridgeConfigEntry) -> bool:
    """Unload a config entry."""
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)

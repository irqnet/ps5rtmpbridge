"""Diagnostics for PS5 RTMP Bridge."""

from __future__ import annotations

from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.const import CONF_PASSWORD
from homeassistant.core import HomeAssistant

from .const import CONF_API_TOKEN
from .coordinator import BridgeConfigEntry

TO_REDACT = {CONF_API_TOKEN, CONF_PASSWORD}


async def async_get_config_entry_diagnostics(hass: HomeAssistant, entry: BridgeConfigEntry) -> dict[str, Any]:
    return {
        "entry": async_redact_data(dict(entry.data), TO_REDACT),
        "options": dict(entry.options),
        "status": entry.runtime_data.data,
    }

"""Config flow for PS5 RTMP Bridge."""

from __future__ import annotations

from collections.abc import Mapping
import logging
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_PORT, CONF_SCAN_INTERVAL, CONF_SSL, CONF_VERIFY_SSL
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.selector import (
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from . import create_client
from .api import BridgeError, CannotConnect, InvalidAuth
from .const import (
    CONF_API_TOKEN,
    DEFAULT_PORT,
    DEFAULT_SCAN_INTERVAL,
    DOMAIN,
    MAX_SCAN_INTERVAL,
    MIN_SCAN_INTERVAL,
)

_LOGGER = logging.getLogger(__name__)

_SECRET = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


def _user_schema(defaults: Mapping[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_HOST, default=defaults.get(CONF_HOST, vol.UNDEFINED)): str,
            vol.Required(CONF_PORT, default=defaults.get(CONF_PORT, DEFAULT_PORT)): vol.All(vol.Coerce(int), vol.Range(min=1, max=65535)),
            vol.Optional(CONF_SSL, default=defaults.get(CONF_SSL, False)): bool,
            vol.Optional(CONF_VERIFY_SSL, default=defaults.get(CONF_VERIFY_SSL, True)): bool,
            vol.Optional(CONF_API_TOKEN): _SECRET,
            vol.Optional(CONF_PASSWORD): _SECRET,
        }
    )


_AUTH_SCHEMA = vol.Schema({vol.Optional(CONF_API_TOKEN): _SECRET, vol.Optional(CONF_PASSWORD): _SECRET})


def _clean(data: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(data)
    if isinstance(out.get(CONF_HOST), str):
        out[CONF_HOST] = out[CONF_HOST].strip().removeprefix("http://").removeprefix("https://").rstrip("/")
    for key in (CONF_API_TOKEN, CONF_PASSWORD):
        if not (isinstance(out.get(key), str) and out[key].strip()):
            out.pop(key, None)
        else:
            out[key] = out[key].strip()
    return out


async def validate(hass: HomeAssistant, data: dict[str, Any]) -> dict[str, Any]:
    """Check the bridge answers and accepts the credentials; return its status."""
    client = create_client(hass, data)
    await client.health()
    return await client.status()


class BridgeConfigFlow(ConfigFlow, domain=DOMAIN):
    """Set up a PS5 RTMP Bridge."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            data = _clean(user_input)
            await self.async_set_unique_id(f"{data[CONF_HOST].lower()}:{data[CONF_PORT]}")
            self._abort_if_unique_id_configured()
            try:
                status = await validate(self.hass, data)
            except InvalidAuth:
                errors["base"] = "invalid_auth"
            except CannotConnect:
                errors["base"] = "cannot_connect"
            except BridgeError:
                _LOGGER.exception("Unexpected answer from the bridge")
                errors["base"] = "unknown"
            else:
                name = (status.get("console") or {}).get("name") or "PS5 RTMP Bridge"
                return self.async_create_entry(title=name, data=data)
            user_input = {k: v for k, v in user_input.items() if k not in (CONF_API_TOKEN, CONF_PASSWORD)}

        return self.async_show_form(step_id="user", data_schema=_user_schema(user_input or {}), errors=errors)

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        entry = self._get_reauth_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            creds = _clean(user_input)
            data = {k: v for k, v in entry.data.items() if k not in (CONF_API_TOKEN, CONF_PASSWORD)} | creds
            try:
                await validate(self.hass, data)
            except InvalidAuth:
                errors["base"] = "invalid_auth"
            except CannotConnect:
                errors["base"] = "cannot_connect"
            except BridgeError:
                errors["base"] = "unknown"
            else:
                return self.async_update_reload_and_abort(entry, data=data)
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=_AUTH_SCHEMA,
            errors=errors,
            description_placeholders={"host": f"{entry.data[CONF_HOST]}:{entry.data[CONF_PORT]}"},
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return BridgeOptionsFlow()


class BridgeOptionsFlow(OptionsFlow):
    """Polling interval."""

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(data={CONF_SCAN_INTERVAL: int(user_input[CONF_SCAN_INTERVAL])})
        current = self.config_entry.options.get(CONF_SCAN_INTERVAL, DEFAULT_SCAN_INTERVAL)
        return self.async_show_form(
            step_id="init",
            data_schema=vol.Schema(
                {
                    vol.Required(CONF_SCAN_INTERVAL, default=current): NumberSelector(
                        NumberSelectorConfig(
                            min=MIN_SCAN_INTERVAL,
                            max=MAX_SCAN_INTERVAL,
                            step=1,
                            unit_of_measurement="s",
                            mode=NumberSelectorMode.BOX,
                        )
                    )
                }
            ),
        )

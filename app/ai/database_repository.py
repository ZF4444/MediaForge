"""PostgreSQL-backed authoritative repository for AI connections and resources."""

from __future__ import annotations

import json
from collections.abc import Iterable
from typing import Any

from app.ai.domain import Connection, ExecutableResource, ModelResource, ResolvedTarget
from app.ai.model_surfaces import model_enabled_for_surface, validate_model_surfaces
from app.core.database import database_connection_sync
from app.core.utils import now_ms


def _json(value: Any, fallback: Any) -> Any:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return fallback
    return value if isinstance(value, type(fallback)) else fallback


class DatabaseAIRepository:
    """The final configuration source. It never reads legacy configuration records."""

    def update_resource(self, resource_id: str, changes: dict[str, Any]) -> None:
        """Update one workflow without replacing connections or other resources."""
        with database_connection_sync() as conn, conn.transaction(), conn.cursor() as cur:
            cur.execute("SELECT * FROM ai_resources WHERE id=%s FOR UPDATE", (resource_id,))
            row = cur.fetchone()
            if row is None:
                raise LookupError("工作流资源不存在")
            settings = {**_json(row["settings_json"], {}), **changes.get("settings", {})}
            cur.execute(
                "UPDATE ai_resources SET name=%s,enabled=%s,settings_json=%s,updated_at=%s WHERE id=%s",
                (
                    changes.get("name", row["name"]),
                    changes.get("enabled", row["enabled"]),
                    json.dumps(settings),
                    now_ms(),
                    resource_id,
                ),
            )

    def create_resource(self, resource: dict[str, Any]) -> None:
        """Insert one new RunningHub workflow without touching other rows."""
        with database_connection_sync() as conn, conn.transaction(), conn.cursor() as cur:
            cur.execute("SELECT protocol FROM ai_connections WHERE id=%s", (resource["connection_id"],))
            connection = cur.fetchone()
            if connection is None:
                raise LookupError("AI 连接不存在")
            if connection["protocol"] != "runninghub":
                raise ValueError("仅支持在 RunningHub 连接下创建工作流资源")
            now = now_ms()
            cur.execute(
                "INSERT INTO ai_resources(id,connection_id,kind,name,schema_json,settings_json,enabled,created_at,updated_at)"
                " VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(id) DO NOTHING RETURNING id",
                (
                    resource["id"],
                    resource["connection_id"],
                    "runninghub_app",
                    resource.get("name") or resource["id"],
                    json.dumps({}),
                    json.dumps(resource.get("settings") or {}),
                    bool(resource.get("enabled", True)),
                    now,
                    now,
                ),
            )
            if cur.fetchone() is None:
                raise FileExistsError("工作流资源已存在")

    def connections(self, *, include_disabled: bool = False) -> list[Connection]:
        query = (
            "SELECT * FROM ai_connections" + ("" if include_disabled else " WHERE enabled=TRUE") + " ORDER BY name,id"
        )
        with database_connection_sync() as conn, conn.cursor() as cur:
            cur.execute(query)
            rows = cur.fetchall()
        return [
            Connection(
                id=row["id"],
                protocol=row["protocol"],
                name=row["name"],
                base_url=row["base_url"],
                enabled=bool(row["enabled"]),
                primary=bool(row["primary_connection"]),
                settings=_json(row["settings_json"], {}),
            )
            for row in rows
        ]

    def models(self, *, include_disabled: bool = False) -> list[ModelResource]:
        query = (
            "SELECT * FROM ai_models"
            + ("" if include_disabled else " WHERE enabled=TRUE")
            + " ORDER BY alias,upstream_model,id"
        )
        with database_connection_sync() as conn, conn.cursor() as cur:
            cur.execute(query)
            rows = cur.fetchall()
        return [
            ModelResource(
                id=row["id"],
                connection_id=row["connection_id"],
                upstream_model=row["upstream_model"],
                kind=row["kind"],
                protocol=row["protocol"],
                enabled=bool(row["enabled"]),
                alias=row["alias"],
                capabilities=frozenset(_json(row["capabilities_json"], [])),
                settings=_json(row.get("settings_json"), {}),
            )
            for row in rows
        ]

    def executable_resources(self, *, include_disabled: bool = False) -> list[ExecutableResource]:
        query = "SELECT * FROM ai_resources" + ("" if include_disabled else " WHERE enabled=TRUE") + " ORDER BY name,id"
        with database_connection_sync() as conn, conn.cursor() as cur:
            cur.execute(query)
            rows = cur.fetchall()
        return [
            ExecutableResource(
                id=row["id"],
                connection_id=row["connection_id"],
                kind=row["kind"],
                name=row["name"],
                enabled=bool(row["enabled"]),
                settings=_json(row["settings_json"], {}),
            )
            for row in rows
        ]

    def runtime_configurations(self) -> list[dict[str, Any]]:
        """Build the short-lived shape consumed by unmigrated executors.

        This adapter is sourced exclusively from the final tables. It is not a
        persistence format and will disappear as the remaining executors move
        to ``ResolvedTarget`` directly.
        """
        connections = self.connections(include_disabled=True)
        by_id: dict[str, dict[str, Any]] = {}
        for connection in connections:
            settings = dict(connection.settings)
            runtime_id = str(settings.get("runtime_id") or settings.get("id") or connection.id)
            by_id[connection.id] = {
                **settings,
                "id": runtime_id,
                "connection_id": connection.id,
                "name": connection.name,
                "protocol": connection.protocol,
                "base_url": connection.base_url,
                "enabled": connection.enabled,
                "primary": connection.primary,
                "chat_models": [],
                "image_models": [],
                "video_models": [],
                "model_aliases": {},
                "model_enabled": {},
                "rh_apps": [],
                "comfy_workflows": [],
                "model_prices": {},
                "omnilojo_model_prices": {},
            }
        for model in self.models(include_disabled=True):
            config = by_id.get(model.connection_id)
            if config is None:
                continue
            key = f"{model.kind}_models"
            config[key].append(model.upstream_model)
            config["model_aliases"][model.upstream_model] = model.alias
            config["model_enabled"][model.upstream_model] = model.enabled
            if any(
                model.settings.get(key) is not None
                for key in (
                    "text_input_per_million",
                    "input_per_million",
                    "image_input_per_million",
                    "output_per_million",
                )
            ):
                price = {
                    "text_input_per_million": model.settings.get(
                        "text_input_per_million", model.settings.get("input_per_million", 0)
                    ),
                    "input_per_million": model.settings.get(
                        "input_per_million", model.settings.get("text_input_per_million", 0)
                    ),
                    "cached_input_per_million": model.settings.get(
                        "cached_input_per_million",
                        model.settings.get("input_per_million", model.settings.get("text_input_per_million", 0)),
                    ),
                    "image_input_per_million": model.settings.get("image_input_per_million", 0),
                    "output_per_million": model.settings.get("output_per_million", 0),
                }
                config["model_prices"][model.upstream_model] = price
                config["omnilojo_model_prices"][model.upstream_model] = price
        for resource in self.executable_resources(include_disabled=True):
            config = by_id.get(resource.connection_id)
            if config is None:
                continue
            item = {**dict(resource.settings), "name": resource.name, "enabled": resource.enabled}
            config["rh_apps" if resource.kind == "runninghub_app" else "comfy_workflows"].append(item)
        return list(by_id.values())

    def resolve_model(
        self,
        *,
        model_id: str = "",
        connection_id: str = "",
        model: str = "",
        kind: str = "",
        surface: str = "",
        include_disabled: bool = False,
    ) -> ResolvedTarget:
        # A scoped switch may override the legacy model flag. Already admitted
        # tasks and schema readers can resolve a pinned model by stable ID.
        models = self.models(include_disabled=True) if surface or (include_disabled and model_id) else self.models()
        connections = {item.id: item for item in self.connections()}
        found = next(
            (
                item
                for item in models
                if item.connection_id in connections
                and (not model_id or item.id == model_id)
                and (not connection_id or item.connection_id == connection_id)
                and (not kind or item.kind == kind)
                and (model_id or not model or item.upstream_model == model)
                and (not surface or model_enabled_for_surface(item, surface))
            ),
            None,
        )
        if found is None:
            raise LookupError("AI model resource not found")
        return ResolvedTarget(connection=connections[found.connection_id], model=found)

    def resolve_executable(
        self, *, resource_id: str = "", connection_id: str = "", kind: str = "", require_enabled: bool = True
    ) -> ResolvedTarget:
        """Resolve a workflow/app resource and its connection.

        ``require_enabled`` is the canvas gate. The resource "enabled" switch only
        controls whether the canvas may offer and run it; non-canvas pages (view
        adjustment, angle, workflow-settings test runs) pass ``False`` so they keep
        working. The owning connection must still be enabled in both modes.
        """
        resources = self.executable_resources(include_disabled=not require_enabled)
        found = (
            next((item for item in resources if item.id == resource_id), None)
            if resource_id
            else next(
                (
                    item
                    for item in resources
                    if (not connection_id or item.connection_id == connection_id) and (not kind or item.kind == kind)
                ),
                None,
            )
        )
        if found is None:
            raise LookupError("AI executable resource not found")
        connection = next((item for item in self.connections() if item.id == found.connection_id), None)
        if connection is None:
            raise LookupError("AI connection not found")
        return ResolvedTarget(connection=connection, resource=found)

    def replace(
        self,
        *,
        connections: Iterable[dict[str, Any]],
        models: Iterable[dict[str, Any]],
        resources: Iterable[dict[str, Any]],
    ) -> None:
        now = now_ms()
        connection_rows = list(connections)
        model_rows = list(models)
        from app.public_media.lifecycle import barrier, enabled

        # Reconfiguration may remove a model, credential or allowed endpoint.
        # Revoke existing task grants before applying the new configuration.
        if enabled():
            for connection in self.connections(include_disabled=True):
                barrier("provider", connection.id)
        from app.core.comfyui import normalize_comfyui_endpoint

        connection_rows = [dict(item) for item in connection_rows]
        existing_connections = None
        for item in connection_rows:
            if item.get("protocol") == "comfyui":
                try:
                    item["base_url"] = normalize_comfyui_endpoint(item.get("base_url") or "")
                except ValueError:
                    # Resource editors submit the entire configuration. Legacy
                    # invalid endpoints must not block unrelated resource edits,
                    # but new/changed endpoints and enabling a connection still
                    # require a valid address.
                    if existing_connections is None:
                        existing_connections = {
                            connection.id: connection for connection in self.connections(include_disabled=True)
                        }
                    existing = existing_connections.get(item.get("id"))
                    if not (
                        existing is not None
                        and existing.protocol == "comfyui"
                        and existing.base_url == (item.get("base_url") or "")
                        and existing.enabled == bool(item.get("enabled", True))
                    ):
                        raise
        from app.services.video_billing import validate_video_token_prices

        for model in model_rows:
            settings = model.get("settings") or {}
            if "enabled_surfaces" in settings:
                validate_model_surfaces(settings["enabled_surfaces"])
            if "video_token_prices" in settings:
                validate_video_token_prices(settings["video_token_prices"])
        resource_rows = list(resources)
        connection_ids = {str(item.get("id") or "") for item in connection_rows}
        if not connection_ids or "" in connection_ids:
            raise ValueError("at least one valid AI connection is required")
        for item in [*model_rows, *resource_rows]:
            if str(item.get("connection_id") or "") not in connection_ids:
                raise ValueError("AI resource references an unknown connection")
        with database_connection_sync() as conn, conn.transaction(), conn.cursor() as cur:
            # Preserve switches omitted by older configuration editors.
            cur.execute("LOCK TABLE ai_models IN SHARE ROW EXCLUSIVE MODE")
            previous_switches = {}
            if model_rows:
                cur.execute("SELECT id,settings_json FROM ai_models")
                previous_switches = {
                    row["id"]: _json(_json(row["settings_json"], {}).get("enabled_surfaces"), {})
                    for row in cur.fetchall()
                }
            cur.execute("DELETE FROM ai_resources")
            cur.execute("DELETE FROM ai_models")
            cur.execute("DELETE FROM ai_connections")
            for item in connection_rows:
                cur.execute(
                    "INSERT INTO ai_connections(id,protocol,name,base_url,secret_ref,enabled,primary_connection,settings_json,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (
                        item["id"],
                        item["protocol"],
                        item.get("name") or item["id"],
                        item.get("base_url") or "",
                        item.get("secret_ref") or item["id"],
                        bool(item.get("enabled", True)),
                        bool(item.get("primary", False)),
                        json.dumps(item.get("settings") or {}),
                        now,
                        now,
                    ),
                )
            for item in model_rows:
                settings = dict(item.get("settings") or {})
                switches = {**previous_switches.get(item["id"], {}), **settings.get("enabled_surfaces", {})}
                if switches:
                    settings["enabled_surfaces"] = switches
                cur.execute(
                    "INSERT INTO ai_models(id,connection_id,kind,upstream_model,protocol,alias,capabilities_json,settings_json,enabled,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (
                        item["id"],
                        item["connection_id"],
                        item["kind"],
                        item["upstream_model"],
                        item.get("protocol") or "openai",
                        item.get("alias") or item["upstream_model"],
                        json.dumps(item.get("capabilities") or []),
                        json.dumps(settings),
                        bool(item.get("enabled", True)),
                        now,
                        now,
                    ),
                )
            for item in resource_rows:
                cur.execute(
                    "INSERT INTO ai_resources(id,connection_id,kind,name,schema_json,settings_json,enabled,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (
                        item["id"],
                        item["connection_id"],
                        item["kind"],
                        item.get("name") or item["id"],
                        json.dumps(item.get("schema") or {}),
                        json.dumps(item.get("settings") or {}),
                        bool(item.get("enabled", True)),
                        now,
                        now,
                    ),
                )

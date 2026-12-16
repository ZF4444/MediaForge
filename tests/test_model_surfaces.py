import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

import main
from app.ai.database_repository import DatabaseAIRepository
from app.ai.domain import Connection, ModelResource
from app.ai.model_surfaces import MODEL_SURFACES, model_enabled_for_surface, validate_model_surfaces


@pytest.fixture
def configured_models(monkeypatch):
    connection = Connection("conn", "openai", "Images", "https://example.com", True)
    image = ModelResource("image", "conn", "upstream", "image", "openai")
    models = [
        replace(image, enabled=False, settings={"enabled_surfaces": {
            "canvas": False, "pose_studio": True, "map_stitch": True,
        }}),
        replace(image, id="legacy", upstream_model="legacy"),
        replace(image, id="video", upstream_model="video", kind="video"),
        replace(image, id="disconnected", connection_id="disabled"),
    ]
    monkeypatch.setattr(DatabaseAIRepository, "connections", lambda self: [connection])
    monkeypatch.setattr(DatabaseAIRepository, "models", lambda self, *, include_disabled=False: [
        model for model in models if include_disabled or model.enabled
    ])
    monkeypatch.setattr(DatabaseAIRepository, "executable_resources", lambda self, **kwargs: [])
    return models


@pytest.mark.parametrize(("surface", "expected"), [
    ("canvas", {"legacy", "video"}),
    ("pose_studio", {"image", "legacy"}),
    ("map_stitch", {"image", "legacy"}),
])
def test_resource_projection_and_resolution_agree(configured_models, surface, expected):
    resources = asyncio.run(main.ai_resources(surface))
    assert {model["id"] for model in resources["models"]} == expected
    repo = DatabaseAIRepository()
    for model in configured_models:
        if model.id in expected:
            assert repo.resolve_model(model_id=model.id, surface=surface).model == model
        else:
            with pytest.raises(LookupError):
                repo.resolve_model(model_id=model.id, surface=surface)


def test_future_surfaces_and_independent_legacy_state(configured_models, monkeypatch):
    model, legacy = configured_models[:2]
    monkeypatch.setitem(MODEL_SURFACES, "future", {"kinds": ("image",), "inherit_enabled": False})
    assert not model_enabled_for_surface(legacy, "future")
    assert model_enabled_for_surface(replace(legacy, settings={"enabled_surfaces": {"future": True}}), "future")
    validate_model_surfaces({"future": True})
    with pytest.raises(ValueError):
        validate_model_surfaces({"future": "false"})

    repo = DatabaseAIRepository()
    with pytest.raises(LookupError):
        repo.resolve_model(model_id=model.id)
    assert repo.resolve_model(model_id=model.id, include_disabled=True).model == model


def test_image_submissions_use_server_selected_surface(configured_models, monkeypatch):
    monkeypatch.setattr(main, "require_target_access", lambda *args: None)
    monkeypatch.setattr(main, "assert_provider_budget_available", AsyncMock())
    execute = AsyncMock(return_value={"images": ["result"]})
    create = AsyncMock()
    enqueue = AsyncMock()
    monkeypatch.setattr(main, "build_online_image_result", execute)
    monkeypatch.setattr(main, "create_canvas_task", create)
    monkeypatch.setattr(main, "enqueue_canvas_task", enqueue)

    payload = main.OnlineImageRequest(prompt="image", model_id="image", source="map_stitch")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(main.create_canvas_image_task(payload))
    assert exc.value.status_code == 404
    create.assert_not_awaited()

    assert asyncio.run(main.pose_studio_transfer(payload)) == {"images": ["result"]}
    assert execute.call_args.kwargs["target"].model.id == "image"
    result = asyncio.run(main.create_map_stitch_image_task(payload))
    assert create.call_args.args[0]["model_id"] == "image"
    enqueue.assert_awaited_once_with(result["task_id"])


def test_configuration_save_preserves_omitted_surface_switches(monkeypatch):
    import json
    from contextlib import nullcontext
    from types import SimpleNamespace

    writes = []

    class Cursor:
        def execute(self, sql, args=None):
            if sql.startswith("INSERT INTO ai_models"):
                writes.append(args)

        def fetchall(self):
            return [{
                "id": "image",
                "settings_json": {"enabled_surfaces": {"canvas": True, "future": False}},
            }]

    connection = SimpleNamespace(cursor=lambda: nullcontext(Cursor()), transaction=nullcontext)
    monkeypatch.setattr("app.ai.database_repository.database_connection_sync", lambda: nullcontext(connection))
    monkeypatch.setattr("app.public_media.lifecycle.enabled", lambda: False)
    DatabaseAIRepository().replace(
        connections=[{"id": "conn", "protocol": "openai"}],
        models=[{
            "id": "image", "connection_id": "conn", "kind": "image", "upstream_model": "image",
            "settings": {"enabled_surfaces": {"canvas": False}},
        }],
        resources=[],
    )

    assert json.loads(writes[0][7])["enabled_surfaces"] == {"canvas": False, "future": False}

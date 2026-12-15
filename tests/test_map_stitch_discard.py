"""Map stitch page cleanup: reference-upload source tag and the discard route.

Storage, the task store and the user id are replaced with in-memory fakes, so nothing here touches
the development database, Redis or MinIO.
"""

import asyncio
import io

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.models import MapStitchDiscardPayload
from app.routers import local_assets, map_stitch
from app.services import storage

USER = "user-1"
OTHER = "user-2"


class FakeStore:
    """files table + task store. ``referenced`` ids behave as in use by a canvas/asset."""

    def __init__(self):
        self.files = {}
        self.tasks = {}
        self.referenced = set()
        self.removed = []

    def add_file(self, file_id, *, owner=USER, source="map-stitch-ref"):
        self.files[file_id] = {"file_id": file_id, "user_id": owner, "source": source, "url": f"/api/files/{file_id}"}

    def add_task(self, task_id, *, owner=USER, file_ids=(), type="online-image", children=()):
        task = {"id": task_id, "owner_id": owner, "type": type, "child_task_ids": list(children)}
        task["result"] = {"image_items": [{"file_id": file_id} for file_id in file_ids]} if file_ids else None
        self.tasks[task_id] = task


@pytest.fixture
def store(monkeypatch):
    fake = FakeStore()

    def user_files(ids, *, user_id=""):
        return {i: fake.files[i] for i in ids if i in fake.files and fake.files[i]["user_id"] == user_id}

    async def get_task(task_id):
        return fake.tasks.get(task_id)

    def remove(url, *, delete_remote=False):
        file_id = url.rsplit("/", 1)[-1]
        assert delete_remote is True
        if file_id not in fake.files:
            return None
        fake.removed.append(file_id)
        return fake.files.pop(file_id)

    async def inline(func, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(map_stitch, "current_user_id", lambda: USER)
    monkeypatch.setattr(map_stitch, "get_user_files_by_ids", user_files)
    monkeypatch.setattr(map_stitch, "get_canvas_task", get_task)
    monkeypatch.setattr(map_stitch, "remove_media_url", remove)
    monkeypatch.setattr(map_stitch, "unreferenced_file_ids", lambda ids: {i for i in ids if i not in fake.referenced})
    monkeypatch.setattr(map_stitch, "run_storage_io", inline)
    monkeypatch.setattr(map_stitch, "audit_event", lambda *a, **k: None)
    return fake


def discard(**body):
    return asyncio.run(map_stitch.discard_map_stitch_files(MapStitchDiscardPayload(**body)))


def test_reference_upload_with_the_page_source_is_deleted(store):
    store.add_file("ref1")
    out = discard(refs=["ref1"])
    assert out == {"deleted": ["ref1"], "skipped_referenced": [], "not_found": [], "rejected": []}
    assert store.removed == ["ref1"]


def test_an_ordinary_upload_is_rejected_and_kept(store):
    store.add_file("mine", source="upload")
    out = discard(refs=["mine"])
    assert out["rejected"] == ["mine"] and out["deleted"] == []
    assert "mine" in store.files


def test_another_users_file_is_reported_as_not_found(store):
    store.add_file("theirs", owner=OTHER)
    out = discard(refs=["theirs"])
    assert out["not_found"] == ["theirs"] and out["rejected"] == []
    assert "theirs" in store.files


def test_a_referenced_file_is_refused_not_deleted(store):
    store.add_file("ref1")
    store.referenced.add("ref1")
    out = discard(refs=["ref1"])
    assert out["skipped_referenced"] == ["ref1"] and out["deleted"] == []
    assert "ref1" in store.files


def test_result_files_of_the_callers_task_are_deleted(store):
    store.add_file("img1", source="generated")
    store.add_task("t1", file_ids=["img1"])
    out = discard(results=[{"task_id": "t1", "file_ids": ["img1"]}])
    assert out["deleted"] == ["img1"]


def test_a_file_the_task_did_not_produce_is_rejected(store):
    store.add_file("img1", source="generated")
    store.add_file("other", source="generated")
    store.add_task("t1", file_ids=["img1"])
    out = discard(results=[{"task_id": "t1", "file_ids": ["other"]}])
    assert out["rejected"] == ["other"] and "other" in store.files


def test_someone_elses_task_authorises_nothing(store):
    store.add_file("img1", source="generated")
    store.add_task("t1", owner=OTHER, file_ids=["img1"])
    out = discard(results=[{"task_id": "t1", "file_ids": ["img1"]}])
    assert out["rejected"] == ["img1"] and "img1" in store.files


def test_a_missing_or_expired_task_authorises_nothing(store):
    store.add_file("img1", source="generated")
    out = discard(results=[{"task_id": "gone", "file_ids": ["img1"]}])
    assert out["rejected"] == ["img1"] and "img1" in store.files


def test_batch_parent_is_expanded_to_its_own_children_only(store):
    store.add_file("a", source="generated")
    store.add_file("b", source="generated")
    store.add_task("c1", file_ids=["a"])
    store.add_task("c2", owner=OTHER, file_ids=["b"])
    store.add_task("parent", type="online-image-batch", children=["c1", "c2"])
    out = discard(results=[{"task_id": "parent", "file_ids": ["a", "b"]}])
    assert out["deleted"] == ["a"] and out["rejected"] == ["b"]


def test_refs_and_results_can_be_sent_together(store):
    store.add_file("ref1")
    store.add_file("img1", source="generated")
    store.add_task("t1", file_ids=["img1"])
    out = discard(refs=["ref1"], results=[{"task_id": "t1", "file_ids": ["img1"]}])
    assert sorted(out["deleted"]) == ["img1", "ref1"]


def test_duplicate_ids_are_deleted_once(store):
    store.add_file("ref1")
    out = discard(refs=["ref1", "ref1"])
    assert out["deleted"] == ["ref1"] and store.removed == ["ref1"]


def test_more_than_twenty_files_in_total_is_a_422(store):
    with pytest.raises(HTTPException) as err:
        discard(refs=[f"r{i}" for i in range(15)], results=[{"task_id": "t", "file_ids": [f"x{i}" for i in range(6)]}])
    assert err.value.status_code == 422


def test_an_empty_request_is_a_422(store):
    with pytest.raises(HTTPException) as err:
        discard()
    assert err.value.status_code == 422


@pytest.mark.parametrize("bad", ["", "  ", "../etc/passwd", "a b", "x" * 200])
def test_malformed_file_ids_are_a_422(store, bad):
    with pytest.raises(HTTPException) as err:
        discard(refs=[bad])
    assert err.value.status_code == 422


def test_the_model_itself_caps_list_sizes():
    with pytest.raises(ValidationError):
        MapStitchDiscardPayload(refs=[f"r{i}" for i in range(21)])


# ---- reference upload source (plan A) ----------------------------------------------------------


class DummyUpload:
    def __init__(self, name="ref.png", content=b"\x89PNG\r\n\x1a\n" + b"0" * 32, content_type="image/png"):
        self.filename = name
        self.content_type = content_type
        self._stream = io.BytesIO(content)

    async def read(self, size=-1):
        return self._stream.read(size)

    async def seek(self, offset):
        self._stream.seek(offset)


@pytest.fixture
def saved(monkeypatch):
    calls = []

    def fake_save(category, filename, fileobj, length, **kw):
        calls.append({"category": category, **kw})
        return {"entry": {"file_id": "f1", "url": "/api/files/f1"}}

    async def inline(func, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(local_assets, "save_media_fileobj", fake_save)
    monkeypatch.setattr(local_assets, "run_storage_io", inline)
    return calls


def upload(**kwargs):
    return asyncio.run(local_assets.upload_ai_reference([DummyUpload()], **kwargs))


def test_upload_without_purpose_keeps_the_default_source(saved):
    result = upload(purpose="")
    assert saved[0]["source"] == "upload"
    assert result["files"][0]["file_id"] == "f1"


def test_upload_called_the_old_way_keeps_the_default_source(saved):
    # Other pages and tests call the function with only ``files``; the Form default must not leak.
    asyncio.run(local_assets.upload_ai_reference([DummyUpload()]))
    assert saved[0]["source"] == "upload"


def test_upload_with_the_map_stitch_purpose_tags_the_file(saved):
    upload(purpose="map-stitch-ref")
    assert saved[0]["source"] == "map-stitch-ref"
    assert saved[0]["category"] == "input"


def test_upload_with_an_unknown_purpose_is_rejected_and_stores_nothing(saved):
    with pytest.raises(HTTPException) as err:
        upload(purpose="something-else")
    assert err.value.status_code == 422
    assert saved == []


def test_the_page_source_keeps_upload_quota_semantics():
    # Only source == "generated" is saved first and warned about afterwards; every other source
    # (including the page's) is blocked by the quota check before the file is stored.
    import inspect

    assert 'if source == "generated"' in inspect.getsource(storage.save_media_fileobj)
    assert local_assets.MAP_STITCH_REF_SOURCE != "generated"

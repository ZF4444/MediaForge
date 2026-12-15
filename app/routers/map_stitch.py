"""Map stitch page: delete the images the page has finished with.

The page uploads reference images and receives generated images through the shared canvas task
queue, so both are stored by the backend. It keeps the final images in the browser and asks this
route to remove the server copies once a task ends.

The route deletes only files the caller can prove belong to the page:
  * ``refs``    -- files uploaded with ``purpose=map-stitch-ref`` (``files.source``), owned by the caller.
  * ``results`` -- files listed in the ``result.image_items`` of a canvas image task owned by the caller.
Files still referenced by history, conversations, canvases, assets or covers are never deleted.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from fastapi import APIRouter, HTTPException

from app.core.auth import current_user_id
from app.core.logging import audit_event, get_logger
from app.core.storage_io import run_storage_io
from app.models import MapStitchDiscardPayload
from app.routers.local_assets import MAP_STITCH_REF_SOURCE
from app.services.canvas_tasks import get_canvas_task
from app.services.storage import get_user_files_by_ids, remove_media_url, unreferenced_file_ids

router = APIRouter()
logger = get_logger("map_stitch")

MAX_DISCARD_FILES = 20
_FILE_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def _valid_file_id(value: Any) -> str:
    text = str(value or "").strip()
    if not _FILE_ID_RE.match(text):
        raise HTTPException(status_code=422, detail="文件编号无效")
    return text


async def _task_file_ids(task_id: str, owner_id: str) -> set[str]:
    """File ids in the results of ``task_id``; empty when the task is missing or not the caller's.

    A batch parent has no result of its own, so its children are read instead. Children are checked
    for ownership individually rather than trusted because the parent says so.
    """
    task = await get_canvas_task(task_id)
    if not task or task.get("owner_id") != owner_id:
        return set()
    tasks = [task]
    if task.get("type") == "online-image-batch":
        children = [await get_canvas_task(str(child)) for child in task.get("child_task_ids") or []]
        tasks = [child for child in children if child and child.get("owner_id") == owner_id]
    ids: set[str] = set()
    for item in tasks:
        result = item.get("result") if isinstance(item.get("result"), dict) else {}
        for image in result.get("image_items") or []:
            file_id = str((image or {}).get("file_id") or "").strip()
            if file_id:
                ids.add(file_id)
    return ids


def _discard_sync(owned: Dict[str, Dict[str, Any]], candidates: List[str]) -> Dict[str, List[str]]:
    """Delete ``candidates`` (already authorised) that exist and are unreferenced."""
    out: Dict[str, List[str]] = {"deleted": [], "skipped_referenced": [], "not_found": []}
    existing = [file_id for file_id in candidates if file_id in owned]
    out["not_found"] = [file_id for file_id in candidates if file_id not in owned]
    free = unreferenced_file_ids(existing)
    for file_id in existing:
        if file_id not in free:
            out["skipped_referenced"].append(file_id)
            continue
        removed = remove_media_url(owned[file_id].get("url") or "", delete_remote=True)
        (out["deleted"] if removed else out["not_found"]).append(file_id)
    return out


@router.post("/api/map-stitch/discard")
async def discard_map_stitch_files(payload: MapStitchDiscardPayload):
    refs = list(dict.fromkeys(_valid_file_id(item) for item in payload.refs))
    results = [
        (item.task_id.strip(), list(dict.fromkeys(_valid_file_id(f) for f in item.file_ids)))
        for item in payload.results
    ]
    total = len(refs) + sum(len(ids) for _task, ids in results)
    if total == 0:
        raise HTTPException(status_code=422, detail="没有要清理的文件")
    if total > MAX_DISCARD_FILES:
        raise HTTPException(status_code=422, detail=f"单次最多清理 {MAX_DISCARD_FILES} 个文件")

    user_id = current_user_id()
    wanted = set(refs)
    for _task, ids in results:
        wanted.update(ids)
    owned = await run_storage_io(get_user_files_by_ids, sorted(wanted), user_id=user_id)

    authorised: List[str] = []
    rejected: List[str] = []
    for file_id in refs:
        # Only reference uploads made by the page; a user's other uploads are never deletable here.
        if file_id in owned and owned[file_id].get("source") != MAP_STITCH_REF_SOURCE:
            rejected.append(file_id)
        else:
            authorised.append(file_id)
    for task_id, file_ids in results:
        produced = await _task_file_ids(task_id, user_id)
        for file_id in file_ids:
            # Unknown ids stay "not_found"; known ids the task did not produce are refused.
            if file_id in owned and file_id not in produced:
                rejected.append(file_id)
            elif file_id not in authorised:
                authorised.append(file_id)

    outcome = await run_storage_io(_discard_sync, owned, authorised)
    outcome["rejected"] = list(dict.fromkeys(rejected))
    audit_event(
        "map_stitch_files_discarded",
        action="delete",
        resource_type="stored_file",
        resource_id=None,
        requested_count=total,
        deleted_count=len(outcome["deleted"]),
        skipped_referenced_count=len(outcome["skipped_referenced"]),
        rejected_count=len(outcome["rejected"]),
        resource_ids=outcome["deleted"],
    )
    return outcome

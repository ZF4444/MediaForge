"""Page-specific availability for configured AI models."""

from app.ai.domain import ModelResource

MODEL_SURFACES = {
    "canvas": {"label": "画布", "kinds": ("chat", "image", "video"), "inherit_enabled": True},
    "pose_studio": {"label": "姿势编辑", "kinds": ("image",), "inherit_enabled": True},
    "map_stitch": {"label": "地图扩展", "kinds": ("image",), "inherit_enabled": True},
}


def model_enabled_for_surface(model: ModelResource, surface: str) -> bool:
    definition = MODEL_SURFACES.get(surface)
    if definition is None or model.kind not in definition["kinds"]:
        return False
    switches = model.settings.get("enabled_surfaces")
    if isinstance(switches, dict) and isinstance(switches.get(surface), bool):
        return switches[surface]
    return bool(definition.get("inherit_enabled", False) and model.enabled)


def validate_model_surfaces(switches: object) -> None:
    if not isinstance(switches, dict) or any(
        not isinstance(key, str) or not key or not isinstance(value, bool)
        for key, value in switches.items()
    ):
        raise ValueError("模型入口开关必须是入口标识到布尔值的映射")

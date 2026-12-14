import pytest

import main
from app.ai.transport import gemini_image_options_from_settings
from app.services.ai_parameters import normalize_parameter_schema, validate_run_settings


def resolve(options, settings):
    fields = [{"id": "ratio", "options": options}] if options else []
    schema = normalize_parameter_schema({"models": {"test": {"image": {"fields": fields}}}})
    provider = {"id": "p", "protocol": "gemini", "image_models": ["test"], "parameter_schema": schema}
    return validate_run_settings(
        kind="image", provider_id="p", model="test", settings=settings, provider_loader=lambda: [provider]
    )


@pytest.mark.parametrize(
    "options,expected",
    [
        (["custom", "source", "1:1", "21:9"], "21:9"),
        (["1:1", "4:1", "8:1"], "4:1"),
        (["32:9", "16:9"], "32:9"),
    ],
)
def test_source_ratio_uses_original_dimensions_and_current_model(monkeypatch, options, expected):
    import app.services.ai_parameters as parameters

    settings = {"ratio": "source", "sourceAspect": "3500:1000", "ratioMatched": "1:1"}
    monkeypatch.setattr(parameters, "validate_run_settings", lambda **kw: resolve(options, kw["settings"]))
    payload = main.normalize_canvas_image_request(main.OnlineImageRequest(prompt="test", run_settings=settings))
    assert payload.run_settings["ratioMatched"] == expected
    resolution, ratio = main.canvas_image_enum_from_settings(payload.run_settings)
    assert gemini_image_options_from_settings(resolution, ratio) == {"aspectRatio": expected, "imageSize": "1K"}
    assert payload.size != "1024x1024"


def test_legacy_source_and_explicit_ratios():
    assert resolve([], {"ratio": "source", "ratioMatched": "9:21"})["values"]["ratioMatched"] == "9:16"
    for ratio in ("1:4", "4:1", "1:8", "8:1", "4:5", "5:4", "32:9"):
        assert resolve([ratio], {"ratio": ratio})["values"]["ratio"] == ratio
    with pytest.raises(ValueError, match="ratio"):
        resolve(["4:1"], {"ratio": "8:1"})
    with pytest.raises(ValueError, match="ratio"):
        resolve(["1:0"], {"ratio": "1:0"})
    with pytest.raises(ValueError, match="比例"):
        resolve(["source", "custom"], {"ratio": "source"})

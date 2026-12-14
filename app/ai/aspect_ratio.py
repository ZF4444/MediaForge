"""Image ratio tokens shared by model configuration and transport."""

import re


def aspect_value(token: str) -> float | None:
    if not isinstance(token, str) or not re.fullmatch(r"[1-9][0-9]{0,8}:[1-9][0-9]{0,8}", token):
        return None
    width, height = token.split(":")
    return int(width) / int(height)

"""Upload and delivery for the images a place's maps are drawn on.

Images arrive base64-encoded inside a JSON body rather than as a multipart
upload. That is not squeamishness about encoding overhead: the handler's refusal
of every content type but `application/json` is what makes a cross-site form
post impossible, because a form can only send text/plain, urlencoded or
multipart. A multipart upload route would open exactly that door, and the third
that base64 adds is paid once per image instead of on every save.
"""

from __future__ import annotations

import base64
import binascii

from quiltor.application.place_maps import MapImageRejected
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import refuse_growth_over_quota, refuse_on_full_disk


def _reject_upload(handler, app, error_code: str, error: Exception | None = None) -> None:
    app.observability.logger.event("warning", "place_map.upload_rejected", error_code=error_code)
    if error is not None:
        handler.send_exception(error)
    else:
        handler.send_api_error(400, error_code=error_code)


@save("/api/place-maps", world=True)
def upload_place_map(handler, request: Request, app) -> None:
    if refuse_on_full_disk(handler):
        return
    with app.lock:
        if refuse_growth_over_quota(handler, request):
            return
    payload = handler._read_json_body()
    if not isinstance(payload, dict):
        return _reject_upload(handler, app, "place_map.invalid_request")
    encoded = payload.get("data")
    if not isinstance(encoded, str) or not encoded:
        return _reject_upload(handler, app, "place_map.invalid_request")
    try:
        # `validate=True` so stray characters are a refusal rather than bytes
        # nobody intended; what arrives here is decided by the sender.
        content = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return _reject_upload(handler, app, "place_map.invalid_encoding")

    try:
        with app.lock:
            # Asked again at the write, as for a document save (T-551).
            if getattr(request.world, "preview", False) and refuse_growth_over_quota(
                handler, request
            ):
                return
            image = app.place_maps.store(content, request.db_path)
            if getattr(request.world, "preview", False):
                # A map the author uploads is a change: the preview becomes a real world.
                app.finish_promotion(request.world.id)
    except MapImageRejected as error:
        return _reject_upload(handler, app, error.code, error)

    handler.send_json(
        {
            "id": image.id,
            "mime": image.mime,
            "width": image.width,
            "height": image.height,
            "byteSize": image.byte_size,
        },
        201,
    )


@get("/api/place-map", world=True)
def read_place_map(handler, request: Request, app) -> None:
    image_id = request.param("id")
    if not image_id:
        return handler.send_api_error(400, error_code="place_map.invalid_request")
    with app.lock:
        content = app.place_maps.content(image_id, request.db_path)
    handler.send_image(content.mime, content.data, content.id)


__all__ = ["read_place_map", "upload_place_map"]

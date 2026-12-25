"""Verify Supabase access tokens and return the authenticated user ID."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from functools import lru_cache
from typing import Any, Callable, Optional
from urllib.parse import urlsplit


class AuthenticationError(Exception):
    """The supplied token is missing, malformed, expired, or invalid."""


class AuthServiceUnavailable(Exception):
    """Supabase configuration or its verification endpoint is unavailable."""


class AuthConfigurationError(Exception):
    """Required Supabase environment configuration is missing or invalid."""


MAX_ACCESS_TOKEN_CHARS = 16_384
MAX_AUTH_RESPONSE_BYTES = 64 * 1024
SUPPORTED_ASYMMETRIC_ALGORITHMS = frozenset({"RS256", "ES256", "ES384", "ES512", "EdDSA"})


def _project_url(value: Optional[str] = None) -> str:
    raw = (value if value is not None else os.environ.get("SUPABASE_URL", "")).strip().rstrip("/")
    try:
        parsed = urlsplit(raw)
        local_http = parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        valid = (parsed.scheme == "https" or local_http) and bool(parsed.hostname) and not parsed.username and not parsed.password
        valid = valid and parsed.path in {"", "/"} and not parsed.query and not parsed.fragment
        _ = parsed.port
    except ValueError:
        valid = False
    if not valid:
        raise AuthConfigurationError("Supabase Auth is not configured with a valid project URL.")
    return raw


@lru_cache(maxsize=4)
def _jwks_client(url: str):
    # Imported lazily so local non-auth tests can run without loading the JWT
    # dependency; deployment installs the pinned PyJWT crypto extra.
    import jwt

    return jwt.PyJWKClient(
        url + "/auth/v1/.well-known/jwks.json",
        cache_jwk_set=True,
        lifespan=300,
        timeout=4,
    )


def _no_redirect_opener():
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    return urllib.request.build_opener(NoRedirect())


def _verify_legacy_hs256(token: str, url: str) -> str:
    """Ask Supabase Auth to validate legacy symmetric JWTs; never keep its secret."""
    publishable_key = os.environ.get("SUPABASE_PUBLISHABLE_KEY", "").strip()
    if not publishable_key:
        raise AuthConfigurationError(
            "SUPABASE_PUBLISHABLE_KEY is required to verify legacy Supabase signing tokens."
        )
    request = urllib.request.Request(
        url + "/auth/v1/user",
        headers={"apikey": publishable_key, "Authorization": "Bearer " + token,
                 "Accept": "application/json"},
        method="GET",
    )
    try:
        with _no_redirect_opener().open(request, timeout=4) as response:
            raw = response.read(MAX_AUTH_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        if exc.code in {400, 401, 403}:
            raise AuthenticationError("Invalid access token.") from None
        raise AuthServiceUnavailable("Supabase Auth could not verify the access token.") from None
    except Exception:
        raise AuthServiceUnavailable("Supabase Auth could not verify the access token.") from None
    if len(raw) > MAX_AUTH_RESPONSE_BYTES:
        raise AuthServiceUnavailable("Supabase Auth returned an oversized user response.")
    try:
        user = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise AuthServiceUnavailable("Supabase Auth returned an invalid user response.") from None
    user_id = user.get("id") if isinstance(user, dict) else None
    if not isinstance(user_id, str) or not user_id or user.get("is_anonymous") is True:
        raise AuthenticationError("A signed-in Supabase user is required.")
    return user_id


def verify_supabase_access_token(token: str) -> str:
    """Verify signature, issuer, audience and expiry; return only verified user identity."""
    if not isinstance(token, str) or not token or len(token) > MAX_ACCESS_TOKEN_CHARS:
        raise AuthenticationError("Invalid access token.")
    url = _project_url()
    try:
        import jwt
    except ImportError:
        raise AuthServiceUnavailable("The JWT verification dependency is not installed.") from None
    try:
        header = jwt.get_unverified_header(token)
    except jwt.InvalidTokenError:
        raise AuthenticationError("Invalid access token.") from None
    algorithm = header.get("alg")
    if algorithm == "HS256":
        return _verify_legacy_hs256(token, url)
    if algorithm not in SUPPORTED_ASYMMETRIC_ALGORITHMS:
        raise AuthenticationError("Unsupported access token signing algorithm.")
    try:
        signing_key = _jwks_client(url).get_signing_key_from_jwt(token).key
    except jwt.InvalidTokenError:
        raise AuthenticationError("Invalid access token.") from None
    except jwt.PyJWKClientConnectionError:
        raise AuthServiceUnavailable("Supabase signing keys could not be loaded.") from None
    except jwt.PyJWKClientError:
        raise AuthenticationError("Invalid access token signing key.") from None
    except Exception:
        raise AuthServiceUnavailable("Supabase signing keys could not be loaded.") from None
    try:
        claims: dict[str, Any] = jwt.decode(
            token,
            signing_key,
            algorithms=[algorithm],
            issuer=url + "/auth/v1",
            audience="authenticated",
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
            leeway=30,
        )
    except jwt.InvalidTokenError:
        raise AuthenticationError("Invalid or expired access token.") from None
    except Exception:
        # For example, a header algorithm that does not fit the published key.
        raise AuthenticationError("Invalid access token.") from None
    user_id = claims.get("sub")
    if (not isinstance(user_id, str) or not user_id or claims.get("role") != "authenticated"
            or claims.get("is_anonymous") is True):
        raise AuthenticationError("A signed-in Supabase user is required.")
    return user_id

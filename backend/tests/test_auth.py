"""Supabase bearer authentication configuration and JWT-verifier contract tests."""
import os
import sys
import types
import unittest
import base64
import json
import time
from unittest.mock import patch

from backend import auth

try:
    import jwt as real_jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
except ImportError:
    real_jwt = None
    rsa = None


class AuthConfigTests(unittest.TestCase):
    def test_project_url_requires_trusted_https_origin(self):
        with self.assertRaises(auth.AuthConfigurationError):
            auth._project_url("")
        with self.assertRaises(auth.AuthConfigurationError):
            auth._project_url("https://project.example/path")
        with self.assertRaises(auth.AuthConfigurationError):
            auth._project_url("http://project.example")
        self.assertEqual(auth._project_url("http://127.0.0.1:54321/"), "http://127.0.0.1:54321")

    def test_invalid_and_oversized_tokens_fail_before_jwt_library_use(self):
        with self.assertRaises(auth.AuthenticationError):
            auth.verify_supabase_access_token("")
        with self.assertRaises(auth.AuthenticationError):
            auth.verify_supabase_access_token("x" * (auth.MAX_ACCESS_TOKEN_CHARS + 1))
        with patch.dict(os.environ, {"SUPABASE_URL": ""}):
            with self.assertRaises(auth.AuthConfigurationError):
                auth.verify_supabase_access_token("not-a-token")

    def test_jwks_verifier_pins_algorithm_issuer_audience_and_required_claims(self):
        class InvalidTokenError(Exception):
            pass

        class PyJWKClientError(Exception):
            pass

        class PyJWKClientConnectionError(PyJWKClientError):
            pass

        client = types.SimpleNamespace(get_signing_key_from_jwt=lambda _token: types.SimpleNamespace(key="verified-key"))
        calls = {}
        fake_jwt = types.SimpleNamespace(
            InvalidTokenError=InvalidTokenError,
            PyJWKClientError=PyJWKClientError,
            PyJWKClientConnectionError=PyJWKClientConnectionError,
            PyJWKClient=lambda uri, **kwargs: (calls.update(jwks_url=uri, jwks_options=kwargs) or client),
            get_unverified_header=lambda _token: {"alg": "ES256", "kid": "key-1"},
            decode=lambda token, key, **kwargs: (calls.update(decode=(token, key, kwargs)) or {
                "sub": "user-123", "role": "authenticated", "iss": "https://p.example/auth/v1",
                "aud": "authenticated", "iat": 1, "exp": 9999999999,
            }),
        )
        auth._jwks_client.cache_clear()
        with patch.dict(sys.modules, {"jwt": fake_jwt}), patch.dict(os.environ, {"SUPABASE_URL": "https://p.example"}):
            self.assertEqual(auth.verify_supabase_access_token("signed-token"), "user-123")
        self.assertEqual(calls["jwks_url"], "https://p.example/auth/v1/.well-known/jwks.json")
        self.assertEqual(calls["decode"][2]["algorithms"], ["ES256"])
        self.assertEqual(calls["decode"][2]["issuer"], "https://p.example/auth/v1")
        self.assertEqual(calls["decode"][2]["audience"], "authenticated")
        self.assertTrue({"exp", "iat", "sub", "iss", "aud"}.issubset(
            set(calls["decode"][2]["options"]["require"])))
        auth._jwks_client.cache_clear()

    def test_jwks_verifier_rejects_unsupported_algorithm_and_non_user_role(self):
        class InvalidTokenError(Exception):
            pass

        class PyJWKClientError(Exception):
            pass

        fake_jwt = types.SimpleNamespace(
            InvalidTokenError=InvalidTokenError,
            PyJWKClientError=PyJWKClientError,
            PyJWKClientConnectionError=PyJWKClientError,
            get_unverified_header=lambda _token: {"alg": "none"},
        )
        with patch.dict(sys.modules, {"jwt": fake_jwt}), patch.dict(os.environ, {"SUPABASE_URL": "https://p.example"}):
            with self.assertRaises(auth.AuthenticationError):
                auth.verify_supabase_access_token("unsigned-token")

        fake_jwt.get_unverified_header = lambda _token: {"alg": "RS256", "kid": "k"}
        fake_jwt.PyJWKClient = lambda *_args, **_kwargs: types.SimpleNamespace(
            get_signing_key_from_jwt=lambda _token: types.SimpleNamespace(key="verified-key"))
        fake_jwt.decode = lambda *_args, **_kwargs: {
            "sub": "anon-123", "role": "anon", "iss": "https://p.example/auth/v1",
            "aud": "authenticated", "iat": 1, "exp": 9999999999,
        }
        auth._jwks_client.cache_clear()
        with patch.dict(sys.modules, {"jwt": fake_jwt}), patch.dict(os.environ, {"SUPABASE_URL": "https://p.example"}):
            with self.assertRaises(auth.AuthenticationError):
                auth.verify_supabase_access_token("signed-anon-token")
        auth._jwks_client.cache_clear()

    def test_legacy_hs256_uses_supabase_user_endpoint_and_publishable_key(self):
        class Response:
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                return False
            def read(self, _limit):
                return b'{"id":"verified-user","is_anonymous":false}'

        captured = {}
        class Opener:
            def open(self, request, timeout):
                captured["request"] = request
                captured["timeout"] = timeout
                return Response()

        with patch.dict(os.environ, {"SUPABASE_PUBLISHABLE_KEY": "publishable-test-key"}), \
                patch.object(auth, "_no_redirect_opener", return_value=Opener()):
            self.assertEqual(auth._verify_legacy_hs256("opaque-access-token", "https://p.example"), "verified-user")
        self.assertEqual(captured["request"].full_url, "https://p.example/auth/v1/user")
        self.assertEqual(captured["request"].get_header("Authorization"), "Bearer opaque-access-token")
        self.assertEqual(captured["request"].get_header("Apikey"), "publishable-test-key")
        self.assertEqual(captured["timeout"], 4)

    @unittest.skipUnless(real_jwt is not None and rsa is not None,
                         "PyJWT[crypto] must be installed to exercise real RSA verification")
    def test_real_pyjwt_verifies_rsa_jwks_and_rejects_tampered_or_wrong_claims(self):
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        wrong_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        numbers = private_key.public_key().public_numbers()

        def encode_uint(value):
            size = (value.bit_length() + 7) // 8
            encoded = value.to_bytes(size, "big")
            return base64.urlsafe_b64encode(encoded).rstrip(b"=").decode("ascii")

        jwks = {"keys": [{"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "auth-test",
                           "n": encode_uint(numbers.n), "e": encode_uint(numbers.e)}]}

        def token(**overrides):
            now = int(time.time())
            claims = {"sub": "verified-user", "role": "authenticated", "iss": "https://p.example/auth/v1",
                      "aud": "authenticated", "iat": now, "exp": now + 300}
            claims.update(overrides)
            return real_jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "auth-test"})

        auth._jwks_client.cache_clear()
        with patch.dict(os.environ, {"SUPABASE_URL": "https://p.example"}), \
                patch.object(real_jwt.PyJWKClient, "fetch_data", return_value=jwks):
            self.assertEqual(auth.verify_supabase_access_token(token()), "verified-user")
            with self.assertRaises(auth.AuthenticationError):
                auth.verify_supabase_access_token(real_jwt.encode(
                    {"sub": "verified-user", "role": "authenticated", "iss": "https://p.example/auth/v1",
                     "aud": "authenticated", "iat": int(time.time()), "exp": int(time.time()) + 300},
                    wrong_key, algorithm="RS256", headers={"kid": "auth-test"}))
            for bad_claims in (
                {"iss": "https://attacker.example/auth/v1"},
                {"aud": "other-app"},
                {"exp": int(time.time()) - 60},
            ):
                with self.subTest(claims=bad_claims), self.assertRaises(auth.AuthenticationError):
                    auth.verify_supabase_access_token(token(**bad_claims))
            # The key ID is public, so anyone can pair it with another algorithm.
            header = base64.urlsafe_b64encode(b'{"alg":"ES256","kid":"auth-test"}').rstrip(b"=").decode()
            for malformed in (".".join([header, *token().split(".")[1:]]), header + ".e30.AA", header + ".!.AA"):
                with self.subTest(token=malformed[-20:]), self.assertRaises(auth.AuthenticationError):
                    auth.verify_supabase_access_token(malformed)
        auth._jwks_client.cache_clear()


if __name__ == "__main__":
    unittest.main()

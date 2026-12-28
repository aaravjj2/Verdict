"""A visitor cannot choose the address their rate limit is counted under."""

import asyncio

import pytest

from mortgage.api.app import ForwardedClient


@pytest.mark.parametrize(("lines", "expected"), [
    ([], "10.0.0.1"),
    ([b"198.51.100.9"], "198.51.100.9"),
    ([b"203.0.113.7, 198.51.100.9"], "198.51.100.9"),
    ([b"203.0.113.7", b"198.51.100.9"], "198.51.100.9"),
    ([b"203.0.113.7, 2001:db8::5"], "2001:db8::5"),
    ([b"  "], "10.0.0.1"),
])
def test_the_address_is_the_one_the_proxy_added(lines, expected):
    seen = []

    async def inner(scope, receive, send):
        seen.append(scope["client"][0])

    scope = {"type": "http", "client": ("10.0.0.1", 1), "headers": [(b"x-forwarded-for", v) for v in lines]}
    asyncio.run(ForwardedClient(inner)(scope, None, None))
    assert seen == [expected]

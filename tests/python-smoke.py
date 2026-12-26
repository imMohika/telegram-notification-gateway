"""Optional SDK compatibility probe. The parent supplies synthetic inputs via stdin."""

import asyncio
import json
import sys
from urllib.parse import urlsplit

from telegram import Bot
from telegram.error import Forbidden, RetryAfter
from telegram.request import HTTPXRequest


async def exercise(mode):
    root = mode["apiRoot"]
    if urlsplit(root).hostname != "127.0.0.1":
        raise ValueError("The compatibility probe requires a local gateway")
    headers = {}
    if "bearer" in mode:
        headers["Authorization"] = "Bearer " + mode["bearer"]
    request = HTTPXRequest(httpx_kwargs={"headers": headers, "trust_env": False})
    async with Bot(mode["token"], base_url=root + "/bot", request=request) as bot:
        assert bot.id == int(mode["token"].split(":")[0])
        sent = await bot.send_message(-10012345, "Python SDK", disable_notification=True)
        assert sent.message_id == 12 and sent.text == "Python SDK"
        await bot.send_document(-10012345, b"python upload", filename="fixture.txt")
        try:
            await bot.send_message(-10012345, "throttle")
        except RetryAfter as error:
            assert error.retry_after == 9
        else:
            raise AssertionError("Missing flood limit")
        try:
            await bot.send_message(-123, "forbidden")
        except Forbidden:
            return
        raise AssertionError("Destination check failed")


async def main():
    for mode in json.load(sys.stdin):
        try:
            await exercise(mode)
        except Exception as error:
            # SDK exceptions may include the entire URL.
            print(mode["label"], type(error).__name__, file=sys.stderr)
            return 1
        print(mode["label"], "passed")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

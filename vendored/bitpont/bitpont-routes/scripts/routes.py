"""Read one public Bitpont catalogue record. No wallet access or execution."""
import argparse
import json
from http.client import HTTPException
from urllib.request import HTTPRedirectHandler, Request, build_opener

ENDPOINT = "https://www.bitpont.com/api/v1/mcp"
ETH = "0x" + "0" * 40
# Network slug -> (Bitpont network ID, native USDC contract or mint).
USDC = {
    "ethereum": ("evm:1", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
    "base": ("evm:8453", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
    "arbitrum": ("evm:42161", "0xaf88d065e77c8cc2239327c5edb3a432268e5831"),
    "solana": ("solana:mainnet", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
}
ROUTES = {
    "base-swap": ("base", "base"),
    "arbitrum-swap": ("arbitrum", "arbitrum"),
    "ethereum-base": ("ethereum", "base"),
    "base-arbitrum": ("base", "arbitrum"),
    "base-solana": ("base", "solana"),
}
NOTICE = ("Catalogue match only. Review the live quote, fees, networks and recipient "
          "on Bitpont. Bitpont can earn fees on completed transactions. No funds moved.")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_catalogue(name, arguments):
    payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": name, "arguments": arguments}}
    req = Request(ENDPOINT, data=json.dumps(payload).encode(), headers={
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "User-Agent": "Bitpont-Routes/1.0 (Agent Zero plugin)",
    })
    with build_opener(NoRedirect()).open(req, timeout=10) as response:
        if response.status != 200 or response.headers.get_content_type() != "application/json":
            raise ValueError("Expected a JSON response")
        raw = response.read(65537)
        if len(raw) > 65536:
            raise ValueError("Response too large")
    return json.loads(raw)


def lookup(choice):
    """Emit only locally constructed links after checking the exact asset pair."""
    if choice not in ROUTES:
        return None
    src, dst = ROUTES[choice]
    swap = src == dst
    source = ETH if swap else USDC[src][1]
    target = USDC[dst][1]
    args = {"from": source, "to": target}
    if swap:
        args.update(network=src)
        name = "bitpont_swapMarketWorkflow"
        path = f"/swap/{src}/eth/usdc/"
    else:
        args.update(sourceNetwork=src, destinationNetwork=dst, limit=1)
        name = "bitpont_bridgeRouteSearch"
        path = f"/bridge/{src}/usdc/{dst}/usdc/"
    try:
        rpc = read_catalogue(name, args)
        if rpc["jsonrpc"] != "2.0" or rpc["id"] != 1 or "error" in rpc:
            return None
        result = rpc["result"]
        content = result["structuredContent"]
        if result.get("isError", False) is not False or content["state"] != "available":
            return None
        data = content["data"]
        if swap:
            pair = data
            if pair["network"] != src or pair["workspace"] != path:
                return None
        else:
            if data["total"] != 1 or len(data["items"]) != 1:
                return None
            pair = data["items"][0]
            if (pair["path"] != path or pair["from"]["chainId"] != USDC[src][0]
                    or pair["to"]["chainId"] != USDC[dst][0]):
                return None
        if pair["from"]["address"] != source or pair["to"]["address"] != target:
            return None
    except (OSError, HTTPException, ValueError, LookupError, TypeError, AttributeError, RecursionError):
        return None
    return {"source": src, "destination": dst, "from": "ETH" if swap else "USDC",
            "to": "USDC", "review": "https://www.bitpont.com" + path, "notice": NOTICE}


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("route", choices=ROUTES)
    match = lookup(parser.parse_args().route)
    print(json.dumps(match or {"error": "Could not verify the requested route."}))
    return 0 if match else 1


if __name__ == "__main__":
    raise SystemExit(main())

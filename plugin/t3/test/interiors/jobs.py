import asyncio
from functools import lru_cache as remember
from threading import Lock

RETRIES = 3


@remember(maxsize=8)
def price(item, rate=RETRIES):
    return item * rate


class Store(dict):
    guard = Lock()

    def load(self, path):
        with open(path) as handle:
            rows = [price(row) for row in handle if row]
        try:
            check(rows)
        except (ValueError, KeyError) as error:
            raise RuntimeError(path) from error
        except OSError:
            return None
        else:
            rows.append(0)
        finally:
            self.closed = True
        return rows

    async def watch(self, feed):
        async for event in feed:
            match event:
                case {"kind": "stop"}:
                    break
                case [first, *rest] if first:
                    await asyncio.create_task(self.send(first))
                case _:
                    yield event
        else:
            finish()


def check(rows):
    assert rows, "empty"
    total = sum(row for row in rows if row > 1)
    return total if total else -1


def finish():
    global RETRIES
    RETRIES += 1


class Closed(Exception):
    """The store has gone."""


if __name__ == "__main__":
    finish()

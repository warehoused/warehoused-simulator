# Warehoused simulator

Moves trucks, forklifts, pallet jacks, dock workers and everyone on foot through the yards and buildings of [Warehoused](https://github.com/warehoused/warehoused-api). It uses only the public device API, so real trackers and scanners can replace it without changing the API.

It decides how things move. The API decides what may happen: which dock a truck gets, which forklift takes a pallet, and when a truck may leave.

```sh
pnpm install
CREDENTIALS_FILE=../warehoused-api/.data/demo-credentials.json pnpm dev
```

| Variable | Default |
|---|---|
| `API_URL` | `http://127.0.0.1:4000` |
| `DEVICE_KEY` or `CREDENTIALS_FILE` | one is required |
| `WARM_UP` | `110` seconds of motion before going live, so a new yard is not empty |

Yard time runs ten times faster than motion. The dashboard can speed both up.

## Traffic

Vehicles do not drive through each other. Before setting off, each one plans its trip against the trips everyone else has already planned, and waits until there is room. If two really block each other, one squeezes past. Nobody drives through a person: people on foot step aside instead. `pnpm traffic` keeps every area as busy as can be and reports work per minute and how often vehicles touch.

## Mistakes in the stock

About 4% of pallets really hold something else than the records say, and a counter misreads one in a hundred. That is what cycle counts find. The same pallet always has the same mistake, so a second count confirms the first.

## Soak test

`HOURS=10 pnpm soak` runs ten hours of yard time against a running API as fast as it can answer. It fails if the recorded movements do not add up to the stock, a pallet goes missing, two trucks share a dock, an event is refused, a vehicle gets stuck or drives through a person, or trucks stand at the docks for more than two minutes of motion on average. Use a fresh API, because it changes the data.

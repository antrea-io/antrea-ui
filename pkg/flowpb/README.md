# pkg/flowpb

The three `.pb.go` files are generated here from the `.proto` files of the upstream
Antrea repository, [antrea-io/antrea](https://github.com/antrea-io/antrea),
`pkg/apis/flow/v1alpha1/`. This repository has no `.proto` source of its own: the
revision of Antrea the files were generated from is recorded in `UPSTREAM_SHA`.

| File in this directory | Generated from                         |
| ---------------------- | -------------------------------------- |
| `flow.pb.go`           | `pkg/apis/flow/v1alpha1/flow.proto`    |
| `service.pb.go`        | `pkg/apis/flow/v1alpha1/service.proto` |
| `service_grpc.pb.go`   | `pkg/apis/flow/v1alpha1/service.proto` |

`policy.go` is written by hand and is not touched by regeneration.

The protos are used as upstream has them, except for `go_package`, which is
rewritten to `antrea.io/antrea-ui/pkg/flowpb`. The proto package name is
unchanged, so the gRPC full method name stays wire-identical to the Flow
Aggregator's. As a result, the generated files differ from upstream's own in the
`go_package` bytes of the embedded descriptor and, possibly, in the formatting of
doc comments.

To move to another upstream revision, run `make update-flowpb` with the revision, which
must be a full commit SHA unless `ANTREA_DIR` points to a local Antrea checkout:

```sh
make update-flowpb FLOWPB_REF=<antrea-commit-sha>
```

The target installs the `protoc` and plugin versions that Antrea uses into `.flowpb-bin/`
(git-ignored; it needs `curl` and `unzip`), then runs
[`hack/update-flowpb.sh`](../../hack/update-flowpb.sh) with them first on `PATH`. The
versions are defined in the script, whose header says where they come from. Without
`FLOWPB_REF` it regenerates from the revision in `UPSTREAM_SHA`. The script regenerates
the three files and rewrites `UPSTREAM_SHA` only if every step succeeds, and it can also
be run directly with its own `protoc` and plugins on `PATH`. CI runs
`make update-flowpb` and fails if the checked-in files change, so a bump of
`UPSTREAM_SHA` must come with regenerated bindings. Review the diff of the generated files
together with the upstream proto changes between the old and the new `UPSTREAM_SHA`.

## Flow source contract

A flow source is any service the UI backend is configured to read flows from
(`flowSources`). It implements `FlowStreamService.GetFlows` as
upstream `service.proto` describes. A source declares which capabilities
it serves: `watch` for `follow=true` and `list` for `follow=false`, which the
UI sends with `since`, `max_count`, scope and peer filters. A compatible source
must:

- Authenticate the forwarded user credential, authorize the verb for the
  requested mode (`watch` or `list` on `flows.observability.antrea.io`) in the
  requested scope, and apply the `EndpointDisclosure` rules.
- Send a non-empty `stream_epoch`, stable for the server process, in the first
  response of every stream, even when no record matches.
- Honor `max_count` and cancellation, and finish a finite query with a
  successful EOF right after the last record. The backend caps a query at
  1,000,000 records and has no resume logic. It asks the source for one record
  more than the limit: receiving that record proves the result was truncated.
  `max_count` follows the order in which the source examines records, as
  `service.proto` says, so a source cannot be assumed to return the newest
  records, and which records make it into a truncated result is arbitrary; any
  such promise belongs to the UI using that source.
- A source may cap `max_count`, but must reject a larger value (for example
  with `InvalidArgument`) rather than end the stream early. `service.proto`
  ends a finite stream only when every record is accounted for or `max_count`
  is reached, and an early end would make a truncated result look complete.
  The backend asks for up to 1,000,001 records, so a source with a lower cap
  must reject such a request, not cut it short.
- Return errors for failed or interrupted queries. `service.proto` gives no
  meaning to `Unavailable` or `FailedPrecondition`; this backend classifies
  them as retryable and reports them as `flow_source_unavailable`. It never
  falls back to another source.

A source reports traffic in one of two ways, which the configuration declares
as `counters`, since `FlowStreamService` offers no way to discover it. With
`totals`, the default, each record carries the connection's cumulative
`octet_total_count` and `packet_total_count`, and
the UI shows those of a connection's latest record. With `deltas`, the UI sums
the delta counters of every record it receives for a connection key, in either
direction, and shows the sums as the totals. A `deltas` source must:

- Give the delta counters their IPFIX meaning (`octetDeltaCount` and
  `packetDeltaCount`, IEs 1 and 2, and their reverse IEs under enterprise
  29305): the traffic since the previous report of the connection.
- Send each record at most once between reconnects. Records may arrive in any order
  and need not carry totals.
- Report an inter-Node connection once, not separately from its source Node
  and its destination Node, unless it correlates the two reports into one
  record as the Flow Aggregator does.

Duplicate records inflate the sums. In a finite query, `since` selects
records with `end_ts >= since` and `max_count` limits how many are returned.
The UI adds each returned delta in full, including any traffic before
`since`. Live sums include all records received since the stream last
connected, including buffered records from before that connection. If the
store evicts a group, only records received after eviction contribute to
its new sums. The UI warns that totals may be partial.

The connection key leaves out the source port, so the sums cover every
connection that shares the rest of the key.

For connection counts, keep `start_ts` and the source port stable across all
records of a connection. Within a group, the UI counts distinct pairs seen
since connect or within a finite query. Without a start time, it uses just
the source port. The UI stores 31-bit fingerprints of these identities, so
rare collisions can merge connections and their denial histories. Once a
group exceeds 16 distinct connection fingerprints, the UI estimates both
total and denied connections, even if only a few were denied. A `~` marks
a HyperLogLog estimate (about 13% standard error per group).
[Antrea #8775](https://github.com/antrea-io/antrea/issues/8775) can cause an
idle correlated connection to be counted twice. Uncorrelated denied retries
can still have different start times after an inactive timeout.

The Flow Aggregator shorthand selects `deltas`. On reconnect, buffered records
rebuild sums and connection counts. The busiest edges can change during
replay. Verdict history survives reconnects. Eviction loses a group's history,
sums, samples and counts. Missing delta records leave totals incomplete.

Live delta throughput averages the change in the group's byte sum over
`rateWindow` ending at its latest record time. The first export after a gap
spreads traffic over `exportInterval`. Late records add bytes to the newest
sample, so replaying records older than the window can temporarily inflate
throughput. Records without a valid end time count toward byte totals but
do not affect throughput. Reordering does not change byte totals. A quiet
group's rate expires one window after receipt of its last timestamped
record, including when old records are replayed.
The page shows zero on the next refresh. It checks for expired rates every
five seconds or half a window, whichever is shorter. Pausing freezes rates.
Finite queries have no rate.

The backend sends an SSE completion event only after the successful completion
of a finite query; EOF at the browser without that event means the query was
interrupted. That event carries `truncated`: true when the source delivered the
record beyond the limit, which the backend drops. A source that sends more than
one record beyond the limit is failed. The current protocol has no aggregation
granularity. See [Flow sources](../../docs/getting-started.md#flow-sources)
for configuration.

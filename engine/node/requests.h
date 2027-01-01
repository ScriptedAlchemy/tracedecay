#ifndef TRACEDECAY_ENGINE_NODE_REQUESTS_H
#define TRACEDECAY_ENGINE_NODE_REQUESTS_H
#include "node_api_internal.h"

#ifdef _WIN32
typedef struct {
  engine_ReportText path, name;
  uint32_t line;
  bool has_line;
} engine_RequestSelector;
typedef struct {
  uint64_t files;
  engine_ReportText commit;
  engine_RequestSelector source, target;
  uint64_t ranges, range_count;
  engine_ReportText root;
  uint64_t others, other_count, hosted, hosted_count, marks, mark_count, paths, path_count, streets, street_count;
  engine_ReportText fingerprint;
  uint32_t operation, limit, depth, frame, host, notes, spare;
  bool has_target, resolve, identity, incoming, omitted, member;
} engine_EngineRequest;
typedef struct {
  uint64_t scope, source, destination, control, telemetry;
  uint32_t workers;
} engine_JobGrant;
#endif
// Rows that a request names only by address, so the header has no copy.
// Lines is in declarations.blood, HostedSource in account_files.blood and
// PathMark in requests.blood.
typedef struct {
  uint32_t start, end;
} Lines;
typedef struct {
  engine_ReportText path, bytes;
} HostedSource;
typedef struct {
  engine_ReportText path;
  uint32_t mark;
} PathMark;
_Static_assert(sizeof(engine_RequestSelector) == 40, "selector layout");
_Static_assert(sizeof(engine_EngineRequest) == 272, "request layout");
_Static_assert(sizeof(engine_JobGrant) == 48, "grant layout");

extern bool td_open_engine(const uint8_t *, size_t, const uint8_t *, size_t, uint64_t *);
extern uint32_t td_admit_job(uint64_t, bool, uint64_t *, uint64_t *);
extern uint32_t td_signal_job(uint64_t, uint32_t);
extern void td_retire_job(uint64_t);
extern bool td_sample(uint64_t, bool);
extern uint32_t td_execute(uint64_t, uint32_t, uint32_t, uint64_t, const engine_EngineRequest *, uint64_t, uint64_t, uint64_t *);
extern uint32_t td_available_processors(void);
extern bool td_telemetry_open(const uint8_t *, size_t, uint64_t *);
extern int32_t td_settle_job(const engine_AnswerValues *, uint64_t, uint32_t, uint64_t, bool *, uint64_t *);
extern void td_release_answer(uint64_t);
extern bool td_admit_query(const engine_EngineRequest *);
extern bool td_admit_page(const engine_EngineRequest *, bool);
extern bool td_admit_text(uint32_t, const uint8_t *, size_t, uint64_t *);

// One entry per method, which `td_execute` runs.
typedef bool EngineEntry(const engine_JobGrant *, const engine_EngineRequest *, uint64_t *);
extern EngineEntry td_job_index, td_job_outline, td_job_names, td_job_impact, td_job_facts, td_job_syntax,
    td_job_select, td_job_reached, td_job_account, td_job_search, td_job_dependencies, td_job_candidates, td_job_unused,
    td_job_map, td_job_places, td_job_leads, td_job_import_targets, td_job_users, td_job_loaders, td_job_marks, td_job_room_program, td_job_program,
    td_job_shapes, td_job_exports;
extern bool td_catalog(uint64_t *answer);

#endif

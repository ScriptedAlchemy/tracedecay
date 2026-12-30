#ifndef TRACEDECAY_ENGINE_NODE_REQUESTS_H
#define TRACEDECAY_ENGINE_NODE_REQUESTS_H
#include "node_api_internal.h"

// Blood's Windows IR mode emits no header. The prototypes and sizes below
// compile next to the generated header on Unix, so drift fails the build.
#ifndef _WIN32
#include "engine/blood/engine.h"
#else
typedef struct {
  uint64_t address, length;
} engine_ReportText;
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
  engine_ReportText exact, suffix, root;
  uint64_t others, other_count, hosted, hosted_count;
  uint32_t operation, limit, depth;
  bool has_target, has_ranges, has_member, has_hosted, resolve;
} engine_EngineRequest;
typedef struct {
  engine_ReportText project, repository, worktree;
} engine_EngineScope;
typedef struct {
  uint64_t scope, source, destination, control, load, telemetry;
  uint32_t workers;
} engine_JobGrant;
typedef struct engine_AnswerValues engine_AnswerValues;
#endif
// Rows that a request names only by address, so the header has no copy.
// Lines is in declarations.blood, HostedSource in account_files.blood.
typedef struct {
  uint32_t start, end;
} Lines;
typedef struct {
  engine_ReportText path, bytes;
} HostedSource;
_Static_assert(sizeof(engine_RequestSelector) == 40, "selector layout");
_Static_assert(sizeof(engine_EngineRequest) == 224, "request layout");
_Static_assert(sizeof(engine_EngineScope) == 48, "scope layout");
_Static_assert(sizeof(engine_JobGrant) == 56, "grant layout");

extern bool td_scope_repository(const uint8_t *, size_t, uint8_t *, size_t);
extern bool td_open_engine(const engine_EngineScope *, uint64_t *);
extern uint32_t td_admit_job(uint64_t, bool, uint64_t *, size_t);
extern uint32_t td_signal_job(uint64_t, uint32_t, uint64_t, uint64_t, uint64_t);
extern void td_retire_job(uint64_t, uint64_t);
extern uint32_t td_sample(uint64_t, bool);
extern uint32_t td_execute(uint64_t, uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t, uint64_t);
extern int32_t blood_last_trap_code(void);
extern uint32_t td_telemetry_open(const uint8_t *, size_t, uint64_t *, size_t);
extern int32_t td_settle_job(const engine_AnswerValues *, uint64_t, uint32_t, uint64_t, bool *, uint64_t *);
extern void td_release_answer(uint64_t);
extern bool td_admit_query(const engine_EngineRequest *);
extern bool td_admit_text(uint32_t, const uint8_t *, size_t, uint64_t *);

// One entry per method. It stores a tape in the last argument, its answer when
// it returns true and its failure otherwise. A stopped entry stores nothing.
typedef bool EngineEntry(const engine_JobGrant *, const engine_EngineRequest *, uint64_t *);
extern EngineEntry td_job_index, td_job_outline, td_job_names, td_job_impact, td_job_facts, td_job_syntax,
    td_job_select, td_job_reached, td_job_account;
extern bool td_catalog(uint64_t *answer);

#endif

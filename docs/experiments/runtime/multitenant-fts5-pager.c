/* Read counters from the exact node:sqlite connection executing the workload. */
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1

static void pager(sqlite3_context *ctx, int argc, sqlite3_value **args) {
    int value, peak;
    int op = sqlite3_value_int(args[0]);
    (void)argc;
    if (op != SQLITE_DBSTATUS_CACHE_HIT && op != SQLITE_DBSTATUS_CACHE_MISS &&
        op != SQLITE_DBSTATUS_CACHE_USED && op != SQLITE_DBSTATUS_CACHE_WRITE) {
        sqlite3_result_error(ctx, "unsupported pager counter", -1);
        return;
    }
    if (sqlite3_db_status(sqlite3_context_db_handle(ctx), op, &value, &peak, 0) != SQLITE_OK) {
        sqlite3_result_error(ctx, "sqlite3_db_status failed", -1);
        return;
    }
    sqlite3_result_int(ctx, value);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
    SQLITE_EXTENSION_INIT2(api);
    (void)error;
    return sqlite3_create_function(db, "bench_pager", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                   0, pager, 0, 0);
}

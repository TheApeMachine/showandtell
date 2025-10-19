/**
 * Query telemetry for performance monitoring
 */
export interface QueryTelemetry {
    indexUsed?: string;
    indexFields?: string[];
    backfillScans: number;
    joinQueries: number;
    dbGetCalls: number;
    resultCount: number;
    fastPath?: "id_eq" | "or_fanout" | "join_table_first";
    warnings: string[];
}

export const createTelemetry = (): QueryTelemetry => ({
    backfillScans: 0,
    dbGetCalls: 0,
    joinQueries: 0,
    resultCount: 0,
    warnings: []
});

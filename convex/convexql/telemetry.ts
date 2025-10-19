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
    fastPath?:
        | "id_eq"
        | "or_fanout"
        | "join_table_first"
        | "many_to_many_reorder"
        | "join_table_first_single"
        | "reverse_id_eq";
    warnings: string[];
    readLimitWarning?: boolean;
    readLimitExceeded?: boolean;
    estimatedReadsRemaining?: number;
}

export const createTelemetry = (): QueryTelemetry => ({
    backfillScans: 0,
    dbGetCalls: 0,
    estimatedReadsRemaining: 4096,
    joinQueries: 0,
    readLimitExceeded: false,
    readLimitWarning: false,
    resultCount: 0,
    warnings: []
});

/**
 * Update telemetry with read limit status
 */
export const updateReadLimitStatus = (telemetry: QueryTelemetry): void => {
    const remaining = 3000 - telemetry.dbGetCalls; // Use 3000 as the effective limit
    telemetry.estimatedReadsRemaining = Math.max(0, remaining);

    if (telemetry.dbGetCalls > 2000 && !telemetry.readLimitWarning) {
        telemetry.readLimitWarning = true;
        telemetry.warnings.push(
            `Approaching read limit: ${telemetry.dbGetCalls}/3000 reads used (${remaining} remaining)`
        );
    }

    if (telemetry.dbGetCalls >= 3000) {
        telemetry.readLimitExceeded = true;
        telemetry.warnings.push(
            `Read limit exceeded: ${telemetry.dbGetCalls} reads. Consider using smaller page sizes or more selective queries.`
        );
    }
};

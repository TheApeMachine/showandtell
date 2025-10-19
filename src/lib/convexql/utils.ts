import pluralize from "pluralize";

/**
 * Gets the foreign key name for a table using robust pluralization.
 *
 * Converts a table name to its singular form and appends "Id" to create
 * the foreign key field name. Uses the pluralize library to handle irregular
 * plurals correctly (e.g., "people" -> "personId", "children" -> "childId").
 *
 * @param table - The table name to convert to a foreign key
 * @returns The foreign key field name (e.g., "userId", "personId")
 *
 * @example
 * getForeignKeyName("users") // "userId"
 * getForeignKeyName("people") // "personId"
 * getForeignKeyName("children") // "childId"
 */
export const getForeignKeyName = (table: string): string => {
    return `${pluralize.singular(table)}Id`;
};

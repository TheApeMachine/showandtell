/**
 * Error thrown when a join alias conflicts with reserved namespace names.
 *
 * This error is thrown during join validation when an alias matches a reserved
 * identifier like "__joined" which is used internally for storing joined data.
 *
 * @example
 * ```typescript
 * throw new JoinAliasConflictError("__joined");
 * // Error: Join alias "__joined" is reserved for internal use. Please choose a different alias.
 * ```
 */
export class JoinAliasConflictError extends Error {
    /**
     * The conflicting alias that caused the error.
     */
    readonly alias: string;

    /**
     * Creates a new JoinAliasConflictError.
     *
     * @param alias - The reserved alias that was attempted to be used
     */
    constructor(alias: string) {
        super(
            `Join alias "${alias}" is reserved for internal use. Please choose a different alias.`
        );
        this.name = "JoinAliasConflictError";
        this.alias = alias;

        // Maintain proper prototype chain for instanceof checks
        Object.setPrototypeOf(this, JoinAliasConflictError.prototype);
    }
}

"use strict";

// Structured API errors. Every response distinguishes validation, auth,
// not-found, conflict, dependency, and server failures (DESIGN.md §6).
class ApiError extends Error {
    constructor(status, code, message, details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

const errors = {
    ApiError,
    validation: (message, details) => new ApiError(400, "VALIDATION_FAILED", message, details),
    unauthenticated: () => new ApiError(401, "UNAUTHENTICATED", "Sign in to continue."),
    forbidden: (permission) =>
        new ApiError(403, "PERMISSION_DENIED", "Your role does not permit this action.", permission ? { permission } : undefined),
    csrf: () => new ApiError(403, "CSRF_REJECTED", "The request could not be verified. Reload the page and try again."),
    notFound: (what = "Resource") => new ApiError(404, "NOT_FOUND", `${what} was not found.`),
    conflict: (code, message, details) => new ApiError(409, code, message, details),
    rateLimited: (retryAfterSec) =>
        new ApiError(429, "RATE_LIMITED", "Too many requests. Try again later.", { retry_after_sec: retryAfterSec }),
    unavailable: (dependency, message) =>
        new ApiError(503, "DEPENDENCY_UNAVAILABLE", message || `${dependency} is unavailable.`, { dependency }),
};

module.exports = errors;

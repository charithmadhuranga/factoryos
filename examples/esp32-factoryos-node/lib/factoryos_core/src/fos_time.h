// UTC timestamp formatting/parsing for contract date-time fields.
#pragma once

#include <cstdint>
#include <string>

namespace fos {

// Formats Unix epoch milliseconds as "YYYY-MM-DDTHH:MM:SS.mmmZ" (UTC).
std::string format_utc_ms(int64_t epoch_ms);

// Parses an RFC 3339 date-time ("Z" or "+HH:MM"/"-HH:MM" offset, optional
// fraction) into Unix epoch milliseconds. Returns false for anything else.
bool parse_rfc3339_ms(const char* text, int64_t& epoch_ms);

// Earliest wall-clock time treated as "synchronized" (2024-01-01T00:00:00Z).
constexpr int64_t kMinimumValidEpochMs = 1704067200000LL;

}  // namespace fos

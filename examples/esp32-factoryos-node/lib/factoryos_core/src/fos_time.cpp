#include "fos_time.h"

#include <cctype>
#include <cstdio>

namespace fos {

namespace {

// Howard Hinnant's days_from_civil / civil_from_days (proleptic Gregorian).
int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
    y -= m <= 2;
    const int64_t era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = static_cast<unsigned>(y - era * 400);
    const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + static_cast<int64_t>(doe) - 719468;
}

void civil_from_days(int64_t z, int64_t& y, unsigned& m, unsigned& d) {
    z += 719468;
    const int64_t era = (z >= 0 ? z : z - 146096) / 146097;
    const unsigned doe = static_cast<unsigned>(z - era * 146097);
    const unsigned yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    y = static_cast<int64_t>(yoe) + era * 400;
    const unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    const unsigned mp = (5 * doy + 2) / 153;
    d = doy - (153 * mp + 2) / 5 + 1;
    m = mp < 10 ? mp + 3 : mp - 9;
    y += m <= 2;
}

bool digits(const char*& p, int count, int& out) {
    out = 0;
    for (int i = 0; i < count; ++i) {
        if (!std::isdigit(static_cast<unsigned char>(*p))) return false;
        out = out * 10 + (*p - '0');
        ++p;
    }
    return true;
}

bool expect(const char*& p, char c) {
    if (*p != c) return false;
    ++p;
    return true;
}

bool is_leap(int64_t y) { return (y % 4 == 0 && y % 100 != 0) || y % 400 == 0; }

}  // namespace

std::string format_utc_ms(int64_t epoch_ms) {
    int64_t days = epoch_ms / 86400000LL;
    int64_t remainder = epoch_ms % 86400000LL;
    if (remainder < 0) {
        remainder += 86400000LL;
        days -= 1;
    }
    int64_t year;
    unsigned month, day;
    civil_from_days(days, year, month, day);
    const int64_t seconds_of_day = remainder / 1000;
    char buffer[32];
    std::snprintf(buffer, sizeof(buffer), "%04d-%02u-%02uT%02d:%02d:%02d.%03dZ", static_cast<int>(year), month, day,
                  static_cast<int>(seconds_of_day / 3600), static_cast<int>((seconds_of_day / 60) % 60),
                  static_cast<int>(seconds_of_day % 60), static_cast<int>(remainder % 1000));
    return std::string(buffer);
}

bool parse_rfc3339_ms(const char* text, int64_t& epoch_ms) {
    if (text == nullptr) return false;
    const char* p = text;
    int year, month, day, hour, minute, second;
    if (!digits(p, 4, year) || !expect(p, '-') || !digits(p, 2, month) || !expect(p, '-') || !digits(p, 2, day)) {
        return false;
    }
    if (*p != 'T' && *p != 't') return false;
    ++p;
    if (!digits(p, 2, hour) || !expect(p, ':') || !digits(p, 2, minute) || !expect(p, ':') || !digits(p, 2, second)) {
        return false;
    }
    static const unsigned kDaysInMonth[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    if (month < 1 || month > 12 || day < 1) return false;
    const unsigned max_day = kDaysInMonth[month - 1] + (month == 2 && is_leap(year) ? 1 : 0);
    if (static_cast<unsigned>(day) > max_day || hour > 23 || minute > 59 || second > 60) return false;

    int millis = 0;
    if (*p == '.') {
        ++p;
        int scale = 100;
        if (!std::isdigit(static_cast<unsigned char>(*p))) return false;
        while (std::isdigit(static_cast<unsigned char>(*p))) {
            millis += (*p - '0') * scale;
            scale /= 10;
            ++p;
        }
    }
    int offset_minutes = 0;
    if (*p == 'Z' || *p == 'z') {
        ++p;
    } else if (*p == '+' || *p == '-') {
        const int sign = *p == '-' ? -1 : 1;
        ++p;
        int offset_hour, offset_minute;
        if (!digits(p, 2, offset_hour) || !expect(p, ':') || !digits(p, 2, offset_minute)) return false;
        if (offset_hour > 23 || offset_minute > 59) return false;
        offset_minutes = sign * (offset_hour * 60 + offset_minute);
    } else {
        return false;
    }
    if (*p != '\0') return false;

    const int64_t days = days_from_civil(year, static_cast<unsigned>(month), static_cast<unsigned>(day));
    const int64_t seconds = days * 86400LL + hour * 3600LL + minute * 60LL + second - offset_minutes * 60LL;
    epoch_ms = seconds * 1000LL + millis;
    return true;
}

}  // namespace fos

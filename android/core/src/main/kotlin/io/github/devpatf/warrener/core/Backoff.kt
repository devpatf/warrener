package io.github.devpatf.warrener.core

import java.time.Duration
import java.time.Instant
import kotlin.random.Random

/** Exponential backoff with jitter in [d/2, d) (the Go agent's Backoff). */
class Backoff(private val min: Duration, private val max: Duration, private val random: Random = Random.Default) {
    private var attempt = 0

    fun next(): Duration {
        val shift = minOf(attempt, 16)
        var d = min.toMillis() shl shift
        if (d <= 0 || d > max.toMillis()) d = max.toMillis()
        attempt++
        return Duration.ofMillis(d / 2 + random.nextLong(d / 2 + 1))
    }

    fun reset() {
        attempt = 0
    }
}

/**
 * When a session from start to exp is renewed: after two thirds of its lifetime, or an hour before the end when the
 * start is unknown (contracts §5, device-session renewal).
 */
fun renewAt(start: Instant?, exp: Instant): Instant =
    if (start != null && exp.isAfter(start)) start.plus(Duration.between(start, exp).multipliedBy(2).dividedBy(3))
    else exp.minus(Duration.ofHours(1))

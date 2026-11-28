package io.github.devpatf.warrener.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/** Warrener's palette (desktop/frontend/src/styles/tokens.css, converted from OKLCH). */
@Immutable
data class Palette(
    val bg: Color, val surface: Color, val surface2: Color, val surface3: Color, val border: Color,
    val text: Color, val text2: Color, val text3: Color,
    val signal: Color, val signalText: Color, val ok: Color, val warn: Color, val error: Color,
)

private val Light = Palette(
    bg = Color(0xFFF5F7F9), surface = Color(0xFFFFFFFF), surface2 = Color(0xFFF3F5F8), surface3 = Color(0xFFEAEDF1),
    border = Color(0xFFDBDEE2), text = Color(0xFF181D24), text2 = Color(0xFF4A5059), text3 = Color(0xFF5E646C),
    signal = Color(0xFF007A7B), signalText = Color(0xFF006868), ok = Color(0xFF1A8A51), warn = Color(0xFFB17000),
    error = Color(0xFFC92F33),
)

private val Dark = Palette(
    bg = Color(0xFF0C0F12), surface = Color(0xFF13161A), surface2 = Color(0xFF191D21), surface3 = Color(0xFF202529),
    border = Color(0xFF292E34), text = Color(0xFFECEFF2), text2 = Color(0xFFB2B8BF), text3 = Color(0xFF8C939B),
    signal = Color(0xFF30B4AD), signalText = Color(0xFF59C5BF), ok = Color(0xFF55C483), warn = Color(0xFFE9B452),
    error = Color(0xFFF2716A),
)

/** Network colours (contracts: teal, blue, violet, rose, amber, lime, cyan, slate). */
val NetworkColors = mapOf(
    "teal" to Color(0xFF2E918C), "blue" to Color(0xFF507CB5), "violet" to Color(0xFF8169AA), "rose" to Color(0xFFB76271),
    "amber" to Color(0xFFB68947), "lime" to Color(0xFF6C9455), "cyan" to Color(0xFF4892A8), "slate" to Color(0xFF717B89),
)

val LocalPalette = staticCompositionLocalOf { Light }

@Composable
fun WarrenerTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val p = if (dark) Dark else Light
    val scheme = if (dark) {
        darkColorScheme(
            primary = p.signal, onPrimary = p.bg, background = p.bg, onBackground = p.text, surface = p.surface,
            onSurface = p.text, surfaceVariant = p.surface2, onSurfaceVariant = p.text2, outline = p.border, error = p.error,
        )
    } else {
        lightColorScheme(
            primary = p.signal, onPrimary = Color.White, background = p.bg, onBackground = p.text, surface = p.surface,
            onSurface = p.text, surfaceVariant = p.surface2, onSurfaceVariant = p.text2, outline = p.border, error = p.error,
        )
    }
    androidx.compose.runtime.CompositionLocalProvider(LocalPalette provides p) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}

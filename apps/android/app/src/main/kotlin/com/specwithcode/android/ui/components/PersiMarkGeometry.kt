package com.specwithcode.android.ui.components

// Copied from apps/ios/SWCKit/Sources/Weave/Components/PersiMarkGeometry.swift, which
// scripts/brand/persi-glyph.mjs writes; do not edit by hand, copy it again when the mark changes.
/**
 * The Persi mark on its 16 unit grid: the prompt (a chevron and a bar), one sweep of the rising
 * ring and the body. The ring is cut where it passes under the prompt and the body. Points are
 * x, y pairs.
 */
internal object PersiMarkGeometry {
    const val GRID = 16f

    /** Width of the prompt's strokes; also the bar's height. */
    const val STROKE = 1.9f

    /** Width of the cut the chevron makes in the ring. */
    const val CUT = 3.7f

    val chevron = floatArrayOf(
        2.6f, 2.4f, 7.1f, 6.9f, 2.6f, 11.4f,
    )

    /** Left, top, width, height. */
    val bar = floatArrayOf(8.6f, 9.5f, 3.6f, 1.9f)
    val barCut = floatArrayOf(7.7f, 8.6f, 5.4f, 3.7f)
    const val BODY_X = 13.1f
    const val BODY_Y = 5.3f
    const val BODY_RADIUS = 2.3f
    const val BODY_CUT_RADIUS = 3.5f

    /** Width of the outline the gold body has on a light surface. */
    const val BODY_EDGE = 0.6f

    /** The ring's sweep: its outer edge, then its inner edge back. */
    val ring = floatArrayOf(
        1.16f, 12.166f, 1.215f, 12.405f, 1.303f, 12.633f, 1.424f, 12.85f,
        1.578f, 13.055f, 1.763f, 13.246f, 1.98f, 13.423f, 2.226f, 13.584f,
        2.501f, 13.73f, 2.803f, 13.859f, 3.131f, 13.97f, 3.483f, 14.064f,
        3.858f, 14.139f, 4.253f, 14.196f, 4.667f, 14.234f, 5.098f, 14.252f,
        5.544f, 14.251f, 6.001f, 14.231f, 6.469f, 14.192f, 6.946f, 14.134f,
        7.427f, 14.057f, 7.912f, 13.962f, 8.398f, 13.849f, 8.882f, 13.718f,
        9.363f, 13.572f, 9.837f, 13.409f, 10.303f, 13.231f, 10.759f, 13.038f,
        11.201f, 12.833f, 11.628f, 12.615f, 12.038f, 12.386f, 12.429f, 12.146f,
        12.799f, 11.898f, 13.145f, 11.642f, 13.468f, 11.379f, 13.764f, 11.111f,
        14.032f, 10.839f, 14.272f, 10.564f, 14.481f, 10.288f, 14.66f, 10.013f,
        14.806f, 9.738f, 14.92f, 9.467f, 15.001f, 9.199f, 15.048f, 8.937f,
        15.061f, 8.681f, 15.04f, 8.434f, 14.985f, 8.195f, 14.897f, 7.967f,
        13.59f, 7.785f, 13.648f, 7.924f, 13.678f, 8.072f, 13.679f, 8.227f,
        13.653f, 8.39f, 13.599f, 8.559f, 13.517f, 8.733f, 13.407f, 8.912f,
        13.271f, 9.095f, 13.109f, 9.28f, 12.921f, 9.468f, 12.709f, 9.656f,
        12.474f, 9.845f, 12.216f, 10.033f, 11.938f, 10.219f, 11.64f, 10.402f,
        11.323f, 10.582f, 10.99f, 10.757f, 10.642f, 10.928f, 10.281f, 11.092f,
        9.908f, 11.249f, 9.525f, 11.399f, 9.135f, 11.54f, 8.738f, 11.672f,
        8.338f, 11.794f, 7.935f, 11.907f, 7.533f, 12.008f, 7.132f, 12.098f,
        6.735f, 12.176f, 6.343f, 12.242f, 5.96f, 12.295f, 5.585f, 12.336f,
        5.223f, 12.364f, 4.873f, 12.379f, 4.538f, 12.38f, 4.219f, 12.369f,
        3.919f, 12.344f, 3.637f, 12.306f, 3.377f, 12.256f, 3.139f, 12.193f,
        2.924f, 12.117f, 2.733f, 12.03f, 2.568f, 11.931f, 2.428f, 11.822f,
        2.315f, 11.702f, 2.23f, 11.572f, 2.172f, 11.433f, 2.142f, 11.285f,
    )

    /** Light and dark colours, as 0xRRGGBB. */
    val ink = 0x2C1170 to 0xF4F0FF
    val ringColor = 0x6D4FB5 to 0xA88CF6
    val gold = 0xFFC24D to 0xFFC24D
    const val GOLD_EDGE = 0x9A6200
    val lavender = 0x6D4FB5 to 0xA88CF6
}

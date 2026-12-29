package com.specwithcode.android.ui.components

import com.specwithcode.android.ui.components.MarkdownParser.Block
import com.specwithcode.android.ui.components.markdown.MarkdownProperty

/**
 * The opening of a long reply: whole blocks up to a character budget, the last one shortened when
 * it alone runs past it. A port of the iPhone's `MarkdownCollapse`, so a collapsed reply lays out
 * only what it shows, not thousands of lines it would then clip.
 */
object MarkdownCollapse {
    /** Enough text to fill a collapsed reply (420 dp) at any width. */
    const val BUDGET = 1_600

    /** The fewest characters worth showing of a block cut short. */
    private const val MIN_ROOM = 200

    /** The blocks to lay out, and whether anything was left out. */
    data class Opening(val blocks: List<Block>, val cut: Boolean)

    fun opening(blocks: List<Block>, budget: Int = BUDGET): Opening {
        val kept = mutableListOf<Block>()
        var used = 0
        for (block in blocks) {
            val size = length(block)
            if (used + size <= budget) {
                kept += block
                used += size
                continue
            }
            val short = shortened(block, budget - used)
            if (short != null) {
                kept += short
            } else if (kept.isEmpty()) {
                // A huge table, quote or list leads the reply: show its text, cut, rather than
                // laying all of it out to clip it.
                kept += Block.Paragraph(cutText(plainText(block), budget))
            }
            return Opening(kept, cut = true)
        }
        return Opening(kept, cut = false)
    }

    fun length(block: Block): Int = when (block) {
        is Block.Heading -> block.text.length
        is Block.Paragraph -> block.text.length
        is Block.Code -> block.code.length
        is Block.ListBlock -> block.items.sumOf { it.text.length }
        is Block.Quote -> block.blocks.sumOf(::length)
        is Block.Table -> (block.header + block.rows.flatten()).sumOf { it.length }
        Block.Rule -> 1
        is Block.Properties -> block.items.sumOf { it.label.length + plain(it.value).length }
        // A picture takes about a third of a collapsed reply.
        is Block.Image -> 500
        is Block.Diagram, is Block.Chart -> 700
    }

    fun plainText(block: Block): String = when (block) {
        is Block.Heading -> block.text
        is Block.Paragraph -> block.text
        is Block.Code -> block.code
        is Block.ListBlock -> block.items.joinToString("\n") { it.text }
        is Block.Quote -> block.blocks.joinToString("\n", transform = ::plainText)
        is Block.Table -> (listOf(block.header) + block.rows).joinToString("\n") { it.joinToString(" | ") }
        Block.Rule -> ""
        is Block.Image -> block.alt
        is Block.Diagram -> block.source
        is Block.Chart -> (listOf(block.chart.title) + block.chart.rows.map { "${it.label} ${it.amount}" }).joinToString("\n")
        is Block.Properties -> block.items.joinToString("\n") { "${it.label}: ${plain(it.value)}" }
    }

    /** [text] cut to [room] characters at the last line break, else the last space. */
    fun cutText(text: String, room: Int): String {
        val head = text.take(maxOf(0, room))
        if (head.length >= text.length) return head
        val end = head.lastIndexOf('\n').takeIf { it >= 0 } ?: head.lastIndexOf(' ').takeIf { it >= 0 } ?: head.length
        return head.substring(0, end)
    }

    /**
     * A paragraph or code block cut at a line or word boundary, a list cut to its whole items, or
     * null when too little room is left to be worth showing.
     */
    fun shortened(block: Block, room: Int): Block? {
        if (room < MIN_ROOM) return null
        return when (block) {
            is Block.Paragraph -> Block.Paragraph(cutText(block.text, room))
            is Block.Code -> block.copy(code = cutText(block.code, room))
            is Block.ListBlock -> {
                var left = room
                val shown = block.items.takeWhile { item ->
                    left -= item.text.length
                    left >= 0
                }
                if (shown.isEmpty()) null else Block.ListBlock(shown)
            }
            else -> null
        }
    }

    private fun plain(value: MarkdownProperty.Value): String = when (value) {
        is MarkdownProperty.Value.Text -> value.markdown
        is MarkdownProperty.Value.Chips -> value.items.joinToString(", ")
    }
}

package com.specwithcode.android

import com.specwithcode.android.ui.chat.TranscriptWindow
import androidx.compose.ui.text.LinkAnnotation
import com.specwithcode.android.ui.components.ImageZoom
import com.specwithcode.android.ui.components.LinkTarget
import com.specwithcode.android.ui.components.MarkdownCollapse
import com.specwithcode.android.ui.components.MarkdownParser
import com.specwithcode.android.ui.components.MarkdownParser.Block
import com.specwithcode.android.ui.components.MarkdownParser.ListItem
import com.specwithcode.android.ui.components.MarkdownParser.Span
import com.specwithcode.android.ui.components.inlineString
import com.specwithcode.android.ui.components.linkTarget
import com.specwithcode.android.ui.components.markdown.HostFileLink
import com.specwithcode.android.ui.components.markdown.MarkdownImageSource
import com.specwithcode.android.ui.components.markdown.MarkdownMedia
import com.specwithcode.android.ui.components.markdown.MarkdownProperty
import com.specwithcode.android.ui.components.markdown.MarkdownTableLayout
import com.specwithcode.android.ui.components.markdown.MarkdownThreadLink
import com.specwithcode.android.ui.components.markdown.MermaidConfig
import com.specwithcode.android.ui.components.markdown.MermaidOutcome
import com.specwithcode.android.ui.theme.WeaveColors
import com.specwithcode.sync.TranscriptRow
import java.io.File
import java.text.NumberFormat
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.double
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MarkdownRenderingTest {
    // Parser parity with the iPhone

    @Test fun aReplyOpeningWithFrontmatterShowsATitleAndAPropertyCard() {
        // iOS MarkdownDocumentTests.replyFrontmatter: never a rule and one heading made of every key.
        assertEquals(
            listOf(Block.Heading(1, "Status"), Block.Properties(listOf(MarkdownProperty("Verdict", MarkdownProperty.Value.Text("ship")))), Block.Paragraph("All green.")),
            MarkdownParser.parse("---\ntitle: Status\nverdict: ship\n---\n\nAll green."),
        )
        assertEquals(MarkdownParser.parse("---\ntitle: Status\n---\nBody"), MarkdownParser.parse("---\r\ntitle: Status\r\n---\r\nBody"))
        // Frontmatter too rich for a table stays visible as YAML; a rule around prose stays a rule.
        val rich = MarkdownParser.parse("---\nowner:\n  name: x\n---\nBody")
        assertEquals(Block.Code("yaml", "owner:\n  name: x"), rich.first())
        assertEquals(Block.Rule, MarkdownParser.parse("---\nJust prose\n\nMore").first())
        // A properties card is prose for the media fallback, never a picture.
        assertEquals("/srv/a.png", MarkdownMedia.fallbackImage("---\nverdict: ship\n---\n\nSaved `/srv/a.png`"))
    }

    @Test fun strikethroughAndAngleAutolinksReadAsTheIphoneDoes() {
        assertEquals(listOf(Span("done", strike = true)), MarkdownParser.inline("~~done~~"))
        assertEquals(listOf(Span("a ~~ b ~~")), MarkdownParser.inline("a ~~ b ~~"))
        assertEquals(listOf(Span("https://example.com", url = "https://example.com")), MarkdownParser.inline("<https://example.com>"))
        assertEquals(listOf(Span("me@example.com", url = "mailto:me@example.com")), MarkdownParser.inline("<me@example.com>"))
        assertEquals(listOf(Span("a < b > c")), MarkdownParser.inline("a < b > c"))
        // Every ASCII punctuation escape drops its backslash.
        assertEquals(listOf(Span("~ \" $ & ~~x~~")), MarkdownParser.inline("\\~ \\\" \\$ \\& \\~~x\\~~"))
        // The app's own schemes parse as autolinks but never open.
        val styled = inlineString("<specwithcode://pair/x> <studio-dev://pair/y>", WeaveColors.Light)
        assertTrue(styled.getLinkAnnotations(0, styled.length).isEmpty())
        assertEquals("specwithcode://pair/x studio-dev://pair/y", styled.text)
    }

    @Test fun bareLinksSurviveMessageMarkdownWithoutLinkifyingCode() {
        // iOS WeaveBehaviorTests.bareLinksSurviveMessageMarkdownWithoutLinkifyingCode.
        fun urls(text: String) = inlineString(text, WeaveColors.Light).let { s ->
            s.getLinkAnnotations(0, s.length).map { (it.item as LinkAnnotation.Url).url }
        }
        assertEquals(listOf("https://example.com/check"), urls("See https://example.com/check"))
        assertEquals(listOf("http://www.example.com"), urls("See www.example.com"))
        assertEquals(emptyList(), urls("Run `https://example.com/check`"))
        assertEquals(emptyList(), urls("specwithcode://pair/token"))
        assertEquals(emptyList(), urls("studio://thread/a/b and /Users/me/www.notes.md"))
        // Sentence punctuation stays outside; brackets the address opened stay in.
        assertEquals(listOf("https://example.com/a"), urls("(see https://example.com/a)."))
        assertEquals(listOf("https://en.wikipedia.org/wiki/Foo_(bar)"), urls("At https://en.wikipedia.org/wiki/Foo_(bar), read."))
        assertEquals(listOf("mailto:me@example.com", "tel:+1-555-0100"), urls("Write me@example.com or call tel:+1-555-0100."))
        // A written link keeps its own target; the bare address inside its label is not linked twice.
        assertEquals(listOf("https://a.example"), urls("[https://b.example](https://a.example)"))
        val text = inlineString("Go to https://example.com now", WeaveColors.Light).text
        assertEquals("Go to https://example.com now", text)
    }

    @Test fun tablesParseWithPaddedAndTrimmedRows() {
        val md = "| Check | Result |\n|---|:---:|\n| Unit tests | Passed |\n| Lint |\n| A | B | extra |\n\nAfter"
        assertEquals(
            listOf(
                Block.Table(listOf("Check", "Result"), listOf(listOf("Unit tests", "Passed"), listOf("Lint", ""), listOf("A", "B"))),
                Block.Paragraph("After"),
            ),
            MarkdownParser.parse(md),
        )
    }

    @Test fun escapedPipesStayInTheirCell() {
        val table = assertIs<Block.Table>(MarkdownParser.parse("| a | b |\n|---|---|\n| x \\| y | z |").single())
        assertEquals(listOf("x \\| y", "z"), table.rows.single())
        assertEquals("x | y", MarkdownParser.inline(table.rows.single()[0]).joinToString("") { it.text })
    }

    @Test fun closedMermaidFenceIsADiagramAndAnOpenOneStaysCode() {
        assertEquals(listOf(Block.Diagram("flowchart TD\n  A --> B")), MarkdownParser.parse("```mermaid\nflowchart TD\n  A --> B\n```"))
        assertEquals(listOf(Block.Code("mermaid", "flowchart TD\n  A --> B")), MarkdownParser.parse("```mermaid\nflowchart TD\n  A --> B"))
        assertEquals(listOf(Block.Code("mermaid", "")), MarkdownParser.parse("```mermaid\n```"))
    }

    @Test fun chartTotalsAndSharesReflectTheAmounts() {
        val number = NumberFormat.getNumberInstance()
        val split = "```Chart\nstack | Split | GB\nA | 1\nB | 1\nC | 1\n```"
        val chart = assertIs<Block.Chart>(MarkdownParser.parse(split).single()).chart
        assertEquals(number.format(3) + " GB", chart.total)
        assertEquals(number.format(1) + " GB", chart.rows.first().amount)
        assertEquals(listOf(33.4, 33.3, 33.3).map { number.format(it) + "%" }, chart.rows.mapNotNull { it.share })
        val tiny = "```chart\nstack | Tiny | GB\nA | 0.001\nB | 99.999\n```"
        val rows = assertIs<Block.Chart>(MarkdownParser.parse(tiny).single()).chart.rows
        assertEquals("<" + number.format(0.1) + "%", rows.first().share)
        assertEquals(">" + number.format(99.9) + "%", rows.last().share)
    }

    @Test fun chartFencesMatchWebAndIPhoneAndStayCodeUntilClosed() {
        val vectors = File("../../../packages/shared/test-fixtures/markdown-charts.json").readText()
        for (vector in Json.parseToJsonElement(vectors).jsonArray) {
            val source = vector.jsonObject.getValue("source").jsonPrimitive.content
            val widths = vector.jsonObject.getValue("widths").jsonArray.map { it.jsonPrimitive.double }
            val open = "```chart\n" + source
            val raw = Block.Code("chart", source)
            assertEquals(raw, MarkdownParser.parse(open).single())
            val block = MarkdownParser.parse(open + "\n```").single()
            if (widths.isEmpty()) {
                assertEquals(raw, block)
            } else {
                val rows = assertIs<Block.Chart>(block).chart.rows
                assertEquals(widths.size, rows.size)
                rows.zip(widths).forEach { (row, width) -> assertEquals(width, row.fraction, 0.0000001) }
            }
        }
    }

    @Test fun nestedListsAndTaskMarkers() {
        val md = "- [x] Find the step\n- [ ] Rotate the token\n  - nested\n    continued\n3. three"
        assertEquals(
            listOf(
                Block.ListBlock(
                    listOf(
                        ListItem("Find the step", 0, ListItem.Marker.Task(true)),
                        ListItem("Rotate the token", 0, ListItem.Marker.Task(false)),
                        ListItem("nested\ncontinued", 1, ListItem.Marker.Bullet),
                        ListItem("three", 0, ListItem.Marker.Number(3)),
                    ),
                ),
            ),
            MarkdownParser.parse(md),
        )
    }

    @Test fun setextHeadingsNestedQuotesAndBoundedDepth() {
        assertEquals(listOf(Block.Heading(1, "Title"), Block.Heading(2, "Sub")), MarkdownParser.parse("Title\n===\n\nSub\n---"))
        assertEquals(listOf(Block.Quote(listOf(Block.Paragraph("a"), Block.Quote(listOf(Block.Paragraph("b")))))), MarkdownParser.parse("> a\n>\n> > b"))
        // A thousand ">" stays text past the depth limit instead of recursing.
        var block: Block = MarkdownParser.parse(">".repeat(1_000) + " deep").single()
        var depth = 0
        while (block is Block.Quote) {
            depth++
            block = block.blocks.single()
        }
        assertEquals(MarkdownParser.MAX_QUOTE_DEPTH, depth)
        assertIs<Block.Paragraph>(block)
    }

    @Test fun imagesAreLiftedOutOfParagraphs() {
        val md = "Before ![Flow](/Users/me/flow.png) after\n\n![Web](https://example.com/a.png)"
        assertEquals(
            listOf(
                Block.Paragraph("Before"),
                Block.Image("Flow", MarkdownImageSource.Host("/Users/me/flow.png")),
                Block.Paragraph("after"),
                Block.Image("Web", MarkdownImageSource.Web("https://example.com/a.png")),
            ),
            MarkdownParser.parse(md),
        )
        // A linked picture drops its wrapper.
        assertEquals(listOf(Block.Image("x", MarkdownImageSource.Host("/a/b.jpg"))), MarkdownParser.parse("[![x](/a/b.jpg)](https://example.com)"))
    }

    @Test fun imagesTheAppCannotShowStayText() {
        for (md in listOf("![rel](images/a.png)", "![svg](/a/b.svg)", "![js](javascript:alert(1))", "![up](/a/../etc/b.png)", "`![code](/a/b.png)`", "![data](data:image/png;base64,AA)")) {
            assertTrue(MarkdownParser.parse(md).none { it is Block.Image }, md)
        }
    }

    @Test fun hostPathsFollowTheIphoneRules() {
        assertEquals("/Users/me/a b.png", HostFileLink.hostPath("/Users/me/a%20b.png"))
        assertEquals("/Users/me/a%20b.png", HostFileLink.hostPath("/Users/me/a%20b.png", decode = false))
        assertEquals("/srv/log.txt", HostFileLink.hostPath("/srv/log.txt:12"))
        assertEquals("/srv/\uD83D\uDE80 a b.png", HostFileLink.hostPath("/srv/\uD83D\uDE80%20a%20b.png"))
        assertEquals("/srv/notes.md", HostFileLink.hostPath("/srv/notes.md#L4"))
        assertEquals("/srv/x.png", HostFileLink.hostPath("file:///srv/x.png"))
        assertNull(HostFileLink.hostPath("file://other-host/srv/x.png"))
        assertNull(HostFileLink.hostPath("//srv/x.png"))
        assertNull(HostFileLink.hostPath("/srv/binary.exe"))
        assertNull(HostFileLink.hostPath("relative/x.png"))
        assertNull(HostFileLink.pathForTarget("https://example.com/x.png"))
        assertEquals("/srv/report.md", HostFileLink.pathForTarget("/srv/report.md"))
    }

    @Test fun remoteAudioImageEmbedsBecomeLinksWithoutTouchingCodeOrImageQueries() {
        val url = "https://example.com/take.MP3?download=1#t=2"
        assertEquals(listOf(Block.Paragraph("Hear [Take]($url) here.")), MarkdownParser.parse("Hear ![Take]($url) here."))
        assertEquals(listOf(Block.Paragraph("[Audio](https://example.com/clip.wav)")), MarkdownParser.parse("![](//example.com/clip.wav)"))
        assertEquals(listOf(Block.Paragraph("`![Take]($url)`")), MarkdownParser.parse("`![Take]($url)`"))
        assertEquals(listOf(Block.Paragraph("[Take](https://example.com)")), MarkdownParser.parse("[![Take]($url)](https://example.com)"))
        assertEquals(url, MarkdownParser.inline("[Take]($url)").single().url)
        val art = "https://example.com/art.png?name=a.mp3"
        assertEquals(listOf(Block.Image("art", MarkdownImageSource.Web(art))), MarkdownParser.parse("![art]($art)"))
    }

    @Test fun audioDestinationsSurviveInlineParsing() {
        for (url in listOf(
            "https://example.com/Voice Memo (1).m4a",
            "https://example.com/a)b.mp3?sig=x%2Fy#t=2",
            "https://audio_host.example/clip.mp3?filter[type]=a|b{c}",
            "https://example.com/clip%2Emp3?x=1",
        )) {
            val block = MarkdownParser.parse("![Take](<$url>)").single() as Block.Paragraph
            assertEquals(url.replace(" ", "%20"), MarkdownParser.inline(block.text).single().url)
        }
        for (url in listOf("https://example.com/folder.mp3/", "https://example.com/.mp3")) {
            assertEquals(listOf(Block.Image("Art", MarkdownImageSource.Web(url))), MarkdownParser.parse("![Art]($url)"))
        }
    }

    @Test fun mediaFallbackPicksTheFirstNamedPictureUnlessOneIsEmbedded() {
        val named = "Saved `/Users/me/shot.png` and [the log](/Users/me/run.log)."
        assertEquals("/Users/me/shot.png", MarkdownMedia.firstUnembeddedImage(MarkdownParser.parse(named)))
        assertEquals("/a/link.png", MarkdownMedia.firstUnembeddedImage(MarkdownParser.parse("See [picture](/a/link.png) and `/a/code.png`")))
        assertNull(MarkdownMedia.firstUnembeddedImage(MarkdownParser.parse("![a](/a/a.png)\n\nand `/a/b.png`")))
        assertNull(MarkdownMedia.firstUnembeddedImage(MarkdownParser.parse("```\n/a/in-a-log.png\n```")))
        assertNull(MarkdownMedia.firstUnembeddedImage(MarkdownParser.parse("<img src=x> and `/a/b.png`")))
    }

    // Links

    @Test fun threadLinksParseLikeTheIphone() {
        val local = MarkdownThreadLink.route("studio://thread/thr_1")!!
        assertNull(local.environmentId)
        assertEquals("thr_1", local.threadId)
        val fleet = MarkdownThreadLink.route("studio://THREAD/env-1/thr%3A2")!!
        assertEquals("env-1", fleet.environmentId)
        assertEquals(listOf("thr:2", "thr%3A2"), fleet.threadIds)
        assertEquals("Fix login", MarkdownThreadLink.route("studio://thread/Fix%20login")!!.threadId)
        for (bad in listOf("studio://thread/", "studio://thread/a/b/c", "studio://thread/..", "studio://thread/a?x=1", "studio://pair/abc", "studio-dev://thread/a", "specwithcode://thread/a")) {
            assertNull(MarkdownThreadLink.route(bad), bad)
        }
        assertEquals("Release", MarkdownThreadLink.label("studio://thread/x", "See [Release](studio://thread/x) now"))
    }

    @Test fun onlyThreadAndHostFileLinksReachTheApp() {
        assertEquals(LinkTarget.Thread("studio://thread/t-1"), linkTarget("studio://thread/t-1"))
        assertEquals(LinkTarget.File("/srv/a.md"), linkTarget("/srv/a.md"))
        // The app's own pairing and deep-link schemes stay plain text.
        for (url in listOf("studio://pair?code=abc", "studio-dev://pair/abc", "specwithcode://pair/abc", "intent://x", "javascript:alert(1)", "relative.md")) {
            assertNull(linkTarget(url), url)
        }
    }

    // Tables

    @Test fun tableColumnsSizeFromVisibleTextWithinBounds() {
        assertEquals(4, MarkdownTableLayout.visibleLength("[docs](https://example.com/very/long)"))
        assertEquals(2, MarkdownTableLayout.visibleLength("**`ab`**"))
        val widths = MarkdownTableLayout.columnWidths(listOf("A", "Notes"), listOf(listOf("x", "y".repeat(80))))
        assertEquals(MarkdownTableLayout.MIN_COLUMN, widths[0])
        assertEquals(MarkdownTableLayout.MAX_COLUMN, widths[1])
        assertEquals(MarkdownTableLayout.MAX_COLUMN * 1.5f, MarkdownTableLayout.columnWidths(listOf("y".repeat(80)), emptyList(), 1.5f)[0])
    }

    // Mermaid

    @Test fun mermaidScaleRule() {
        // Fits: drawn at its own size.
        assertEquals(1f, MermaidConfig.scale(300f, 200f, 360f))
        // Fitted down while that stays at or above half size.
        assertEquals(0.6f, MermaidConfig.scale(600f, 200f, 360f), 0.001f)
        // Too wide to read fitted: 0.7 with sideways scroll.
        assertEquals(0.7f, MermaidConfig.scale(1_000f, 200f, 360f))
        // Never taller than 520.
        assertEquals(0.5f, MermaidConfig.scale(200f, 1_040f, 360f))
        assertEquals(0.5f, MermaidConfig.scale(200f, 1_040f, 0f))
        assertEquals(1f, MermaidConfig.scale(0f, 0f, 360f))
    }

    @Test fun mermaidSourceIsPassedAsAJsonLiteralNeverSpliced() {
        val hostile = "flowchart TD\n A[\"\"]); fetch('https://x'); (\"\"]"
        val call = MermaidConfig.startCall(7, hostile, dark = true)
        val literal = call.removePrefix("window.__swcStart(7, ").substringBefore(", true, {")
        assertEquals(hostile, Json.parseToJsonElement(literal).let { (it as JsonPrimitive).content })
        assertTrue(call.contains("\"securityLevel\""))
    }

    @Test fun mermaidPagesLoadNothingAndTheBootstrapScrubs() {
        val page = MermaidConfig.page("<svg></svg>", zoomable = false)
        assertTrue(page.contains("default-src 'none'"))
        assertFalse(page.contains("<script"))
        assertTrue(MermaidConfig.RENDERER_PAGE.contains("default-src 'none'"))
        for (needle in listOf("securityLevel: \"strict\"", "htmlLabels: false", "foreignObject", "xlink:href", "@import")) {
            assertTrue(MermaidConfig.bootstrap.contains(needle), needle)
        }
        val vars = MermaidConfig.themeVariables(dark = false)
        assertEquals("#6d4fb5", vars["primaryBorderColor"])
        assertEquals("#6d4fb5", vars["pie1"])
        assertEquals("transparent", vars["background"])
        assertEquals("#a88cf6", MermaidConfig.themeVariables(dark = true)["nodeBorder"])
    }

    @Test fun mermaidResultsDecode() {
        fun wrap(json: String) = JsonPrimitive(json).toString()
        assertNull(MermaidConfig.parseCollected("null"))
        assertNull(MermaidConfig.parseCollected(null))
        val ok = assertIs<MermaidOutcome.Diagram>(MermaidConfig.parseCollected(wrap("""{"svg":"<svg/>","width":320,"height":200}""")))
        assertEquals(320f, ok.diagram.width)
        val error = assertIs<MermaidOutcome.Failure>(MermaidConfig.parseCollected(wrap("""{"error":"Error: Parse error on line 2:\nmore"}""")))
        assertEquals("Parse error on line 2:", error.message)
        assertEquals(MermaidConfig.NO_PICTURE, assertIs<MermaidOutcome.Failure>(MermaidConfig.parseCollected(wrap("""{"svg":"<svg/>","width":0,"height":2}"""))).message)
        assertEquals(160, MermaidConfig.message("x".repeat(400)).length)
    }

    // Transcript window

    // Collapsing long replies and messages

    @Test fun aCollapsedReplyKeepsOnlyItsOpening() {
        // iOS TranscriptWindowTests.aCollapsedReplyKeepsOnlyItsOpening.
        val paragraph = Block.Paragraph("word ".repeat(40))
        val opening = MarkdownCollapse.opening(List(60) { paragraph })
        assertTrue(opening.cut)
        assertTrue(opening.blocks.size < 10)
        assertTrue(opening.blocks.sumOf(MarkdownCollapse::length) <= MarkdownCollapse.BUDGET)
    }

    @Test fun oneHugeBlockIsShortenedAtALineBreak() {
        val code = (1..2000).joinToString("\n") { "line $it" }
        val opening = MarkdownCollapse.opening(listOf(Block.Code("text", code)))
        assertTrue(opening.cut)
        val kept = assertIs<Block.Code>(opening.blocks.single())
        assertTrue(kept.code.length <= MarkdownCollapse.BUDGET)
        assertTrue(code.startsWith(kept.code + "\n"))
        // A huge table that leads the reply shows as its text, cut at a word.
        val table = Block.Table(listOf("A", "B"), List(400) { listOf("cell $it", "more words here") })
        val shown = assertIs<Block.Paragraph>(MarkdownCollapse.opening(listOf(table)).blocks.single())
        assertTrue(shown.text.length <= MarkdownCollapse.BUDGET && shown.text.startsWith("A | B\ncell 0 | more words here"))
        // A list keeps whole items; too little room left drops the block.
        val items = List(50) { ListItem("item number $it with words", 0, ListItem.Marker.Bullet) }
        val list = assertIs<Block.ListBlock>(MarkdownCollapse.opening(listOf(Block.Paragraph("x".repeat(1000)), Block.ListBlock(items))).blocks.last())
        assertTrue(list.items.isNotEmpty() && items.take(list.items.size) == list.items)
        assertEquals(1, MarkdownCollapse.opening(listOf(Block.Paragraph("x".repeat(1450)), Block.Paragraph("y".repeat(400)))).blocks.size)
    }

    @Test fun aReplyWithinTheBudgetIsWhole() {
        val blocks = listOf(Block.Heading(2, "Status"), Block.Paragraph("Short."), Block.Rule)
        assertEquals(MarkdownCollapse.Opening(blocks, cut = false), MarkdownCollapse.opening(blocks))
        // A picture takes about a third of a collapsed reply; its text is its alt.
        val image = Block.Image("A chart", MarkdownImageSource.Host("/srv/chart.png"))
        assertEquals(500, MarkdownCollapse.length(image))
        assertEquals("A chart", MarkdownCollapse.plainText(image))
        assertEquals(
            "Verdict".length + "ship".length + "Tags".length + "a, b".length,
            MarkdownCollapse.length(Block.Properties(listOf(MarkdownProperty("Verdict", MarkdownProperty.Value.Text("ship")), MarkdownProperty("Tags", MarkdownProperty.Value.Chips(listOf("a", "b")))))),
        )
    }

    @Test fun messagePicturesZoomWithinRangeAndDoubleTapToggles() {
        // iOS AttachmentViewerTests.zoomStaysInRange and doubleTapZoomsInThenBackOut.
        assertEquals(1f, ImageZoom.clamped(0.2f))
        assertEquals(3f, ImageZoom.clamped(3f))
        assertEquals(5f, ImageZoom.clamped(40f))
        assertEquals(8f, ImageZoom.clamped(40f, max = 8f))
        assertEquals(2.5f, ImageZoom.afterDoubleTap(1f))
        assertEquals(1f, ImageZoom.afterDoubleTap(2.5f))
        assertEquals(1f, ImageZoom.afterDoubleTap(4f))
    }

    @Test fun transcriptWindowShowsTheNewestRowsAndRevealsMore() {
        val rows = (1..320).map { TranscriptRow("r$it", TranscriptRow.Kind.Notice("$it")) }
        val first = TranscriptWindow.shown(rows, TranscriptWindow.STEP)
        assertEquals(170, first.hidden)
        assertEquals("r171", first.rows.first().id)
        assertEquals("r320", first.rows.last().id)
        assertEquals(20, TranscriptWindow.shown(rows, TranscriptWindow.STEP * 2).hidden)
        assertEquals(0, TranscriptWindow.shown(rows.take(10), TranscriptWindow.STEP).hidden)
        assertEquals(300, TranscriptWindow.limitRevealing("r21", rows, 150))
        assertEquals(150, TranscriptWindow.limitRevealing("missing", rows, 150))
    }
}

package com.anonymous.bulwarkmobile

internal object DnsAnswers {
    const val SRV = 33
    const val MX = 15

    fun parse(packet: ByteArray, type: Int): List<Map<String, Any>> = try {
        Reader(packet).answers(type)
    } catch (_: IllegalArgumentException) {
        emptyList()
    }

    private class Reader(val data: ByteArray) {
        var pos = 0

        fun byte(): Int {
            require(pos < data.size)
            return data[pos++].toInt() and 255
        }

        fun word() = byte() * 256 + byte()

        fun name(): String {
            val labels = mutableListOf<String>()
            var resume = -1
            var jumps = 0
            var length = 1
            while (true) {
                val size = byte()
                if (size == 0) break
                if (size >= 192) {
                    val offset = (size and 63) * 256 + byte()
                    require(offset < pos - 2 && ++jumps <= 128)
                    if (resume < 0) resume = pos
                    pos = offset
                    continue
                }
                length += size + 1
                require(size <= 63 && length <= 255 && pos + size <= data.size)
                val label = String(data, pos, size, Charsets.US_ASCII)
                require('.' !in label)
                labels.add(label)
                pos += size
            }
            if (resume >= 0) pos = resume
            return if (labels.isEmpty()) "." else labels.joinToString(".")
        }

        fun answers(type: Int): List<Map<String, Any>> = buildList {
            pos = 2
            require(word() and 0xfa0f == 0x8000) // response, standard, complete, NOERROR
            val questions = word()
            val count = word()
            pos = 12
            repeat(questions) {
                name()
                pos += 4
            }
            repeat(count) {
                name()
                val kind = word()
                val cls = word()
                pos += 4 // TTL
                val size = word()
                val end = pos + size
                require(end <= data.size)
                if (cls == 1 && kind == type) {
                    when (kind) {
                        SRV -> add(mapOf("priority" to word(), "weight" to word(),
                            "port" to word(), "target" to name()))
                        MX -> add(mapOf("preference" to word(), "exchange" to name()))
                    }
                    require(pos == end)
                }
                pos = end
            }
        }
    }
}

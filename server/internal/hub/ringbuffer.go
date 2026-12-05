package hub

import (
	"sync"
	"time"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

const (
	minRingBytes = 1024
	// envelopeOverhead approximates fixed per-envelope memory (struct, headers).
	envelopeOverhead = 64
)

// RingBuffer stores the latest envelopes for a session with monotonically increasing seq.
// It is a circular buffer bounded by both event count and approximate payload bytes.
type RingBuffer struct {
	mu       sync.Mutex
	items    []protocol.Envelope
	sizes    []int64
	head     int
	count    int
	bytes    int64
	maxBytes int64
	nextSeq  uint64
}

func NewRingBuffer(capacity int, maxBytes int64) *RingBuffer {
	if capacity < 1 {
		capacity = 1
	}
	if maxBytes < minRingBytes {
		maxBytes = minRingBytes
	}
	return &RingBuffer{
		items:    make([]protocol.Envelope, capacity),
		sizes:    make([]int64, capacity),
		maxBytes: maxBytes,
		nextSeq:  1,
	}
}

func envelopeSize(env protocol.Envelope) int64 {
	return int64(len(env.Payload) + len(env.Type) + len(env.SessionID) + len(env.ClientID) + envelopeOverhead)
}

// evictOldest drops the oldest event and zeroes its slot so memory can be released.
func (rb *RingBuffer) evictOldest() {
	rb.bytes -= rb.sizes[rb.head]
	rb.items[rb.head] = protocol.Envelope{}
	rb.sizes[rb.head] = 0
	rb.head = (rb.head + 1) % len(rb.items)
	rb.count--
}

// Push assigns the next sequence number and appends the envelope.
// The newest event is always kept, even if it alone exceeds the byte budget.
func (rb *RingBuffer) Push(env protocol.Envelope) protocol.Envelope {
	rb.mu.Lock()
	defer rb.mu.Unlock()

	env.Seq = rb.nextSeq
	rb.nextSeq++
	if env.TS == 0 {
		env.TS = time.Now().UnixMilli()
	}

	size := envelopeSize(env)
	for rb.count > 0 && (rb.count == len(rb.items) || rb.bytes+size > rb.maxBytes) {
		rb.evictOldest()
	}
	idx := (rb.head + rb.count) % len(rb.items)
	rb.items[idx] = env
	rb.sizes[idx] = size
	rb.bytes += size
	rb.count++
	return env
}

// LastSeq returns the highest sequence number assigned so far (0 if empty).
func (rb *RingBuffer) LastSeq() uint64 {
	rb.mu.Lock()
	defer rb.mu.Unlock()
	if rb.nextSeq <= 1 {
		return 0
	}
	return rb.nextSeq - 1
}

// Since returns all buffered envelopes with Seq > lastSeq.
// truncated is true when events after lastSeq have already been evicted.
func (rb *RingBuffer) Since(lastSeq uint64) (out []protocol.Envelope, truncated bool) {
	rb.mu.Lock()
	defer rb.mu.Unlock()

	if rb.count == 0 {
		return nil, false
	}

	oldest := rb.items[rb.head].Seq
	if lastSeq > 0 && lastSeq+1 < oldest {
		truncated = true
	} else if lastSeq == 0 && oldest > 1 {
		truncated = true
	}

	for i := 0; i < rb.count; i++ {
		item := rb.items[(rb.head+i)%len(rb.items)]
		if item.Seq > lastSeq {
			out = append(out, item)
		}
	}
	return out, truncated
}

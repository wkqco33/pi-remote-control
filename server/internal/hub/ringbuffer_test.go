package hub

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/wkqco33/pi-remote-control/server/internal/protocol"
)

func TestRingBufferWrapAndSince(t *testing.T) {
	rb := NewRingBuffer(3, 1<<20)
	if rb.LastSeq() != 0 {
		t.Fatalf("expected initial LastSeq 0, got %d", rb.LastSeq())
	}

	for i := 0; i < 5; i++ {
		env := rb.Push(protocol.Envelope{Type: protocol.TypeStreamDelta})
		if env.Seq != uint64(i+1) {
			t.Fatalf("expected seq %d, got %d", i+1, env.Seq)
		}
	}

	if rb.LastSeq() != 5 {
		t.Fatalf("expected LastSeq 5, got %d", rb.LastSeq())
	}

	// Items in buffer are 3, 4, 5.
	items, truncated := rb.Since(0)
	if !truncated || len(items) != 3 || items[0].Seq != 3 || items[2].Seq != 5 {
		t.Fatalf("unexpected Since(0): truncated=%v items=%#v", truncated, items)
	}

	items, truncated = rb.Since(2)
	if truncated || len(items) != 3 || items[0].Seq != 3 {
		t.Fatalf("expected exact continuity from seq 2, got truncated=%v len=%d", truncated, len(items))
	}

	items, truncated = rb.Since(1)
	if !truncated || len(items) != 3 {
		t.Fatalf("expected truncated=true from seq 1, got truncated=%v len=%d", truncated, len(items))
	}

	items, truncated = rb.Since(5)
	if truncated || len(items) != 0 {
		t.Fatalf("expected empty Since(5), got truncated=%v len=%d", truncated, len(items))
	}
}

func payload(n int) json.RawMessage {
	return json.RawMessage(strings.Repeat("x", n))
}

func seqs(items []protocol.Envelope) []uint64 {
	out := make([]uint64, len(items))
	for i, it := range items {
		out[i] = it.Seq
	}
	return out
}

func TestRingBufferWraparoundOrder(t *testing.T) {
	rb := NewRingBuffer(4, 1<<20)
	for i := 0; i < 10; i++ {
		rb.Push(protocol.Envelope{Type: "t"})
	}
	items, _ := rb.Since(0)
	got := seqs(items)
	want := []uint64{7, 8, 9, 10}
	for i := range want {
		if len(got) != len(want) || got[i] != want[i] {
			t.Fatalf("want %v, got %v", want, got)
		}
	}
}

func TestRingBufferByteEviction(t *testing.T) {
	// Each event is ~400+overhead bytes; budget fits two.
	rb := NewRingBuffer(100, 1100)
	for i := 0; i < 5; i++ {
		rb.Push(protocol.Envelope{Type: "t", Payload: payload(400)})
	}
	items, truncated := rb.Since(0)
	if !truncated {
		t.Fatalf("expected truncated after byte eviction")
	}
	got := seqs(items)
	if len(got) != 2 || got[0] != 4 || got[1] != 5 {
		t.Fatalf("expected [4 5], got %v", got)
	}
	if _, truncated = rb.Since(3); truncated {
		t.Fatalf("Since(3) should be contiguous")
	}
	if _, truncated = rb.Since(2); !truncated {
		t.Fatalf("Since(2) should be truncated")
	}
}

func TestRingBufferOversizedEventKept(t *testing.T) {
	rb := NewRingBuffer(10, 1024)
	rb.Push(protocol.Envelope{Type: "t", Payload: payload(10)})
	big := rb.Push(protocol.Envelope{Type: "t", Payload: payload(5000)})
	items, _ := rb.Since(0)
	if len(items) != 1 || items[0].Seq != big.Seq {
		t.Fatalf("expected only oversized event kept, got %v", seqs(items))
	}
	rb.Push(protocol.Envelope{Type: "t"})
	items, _ = rb.Since(0)
	if len(items) != 1 || items[0].Seq != big.Seq+1 {
		t.Fatalf("expected oversized event evicted by next push, got %v", seqs(items))
	}
}

func TestRingBufferEvictedSlotsZeroed(t *testing.T) {
	rb := NewRingBuffer(2, 1<<20)
	for i := 0; i < 2; i++ {
		rb.Push(protocol.Envelope{Type: "t", Payload: payload(100)})
	}
	rb.mu.Lock()
	rb.evictOldest()
	zeroed := rb.items[0].Payload == nil && rb.sizes[0] == 0
	rb.mu.Unlock()
	if !zeroed {
		t.Fatalf("evicted slot not zeroed")
	}
}

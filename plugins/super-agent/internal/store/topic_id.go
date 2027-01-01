package store

import "strings"

// CanonicalConversationKey converts a gateway topic target (e.g. "web:main/th-1" or "web:main")
// to its ConversationId form ("web#main#th-1" or "web#main"). Non-topic refs are returned trimmed.
func CanonicalConversationKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.Contains(s, "#") {
		return s
	}
	colon := strings.IndexByte(s, ':')
	if colon <= 0 || colon >= len(s)-1 {
		return s
	}
	platform := s[:colon]
	if strings.ContainsAny(platform, "/ \t\n\r") {
		return s
	}
	rest := s[colon+1:]
	if slash := strings.IndexByte(rest, '/'); slash > 0 && slash < len(rest)-1 {
		return platform + "#" + rest[:slash] + "#" + rest[slash+1:]
	}
	return platform + "#" + rest
}

// TopicIDAliases returns all equivalent gateway representations of a topic ID
// (e.g. both "web:main/th-1" and "web#main#th-1"), preserving the input first.
func TopicIDAliases(raw string) []string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	out := []string{s}
	add := func(v string) {
		v = strings.TrimSpace(v)
		if v == "" {
			return
		}
		for _, existing := range out {
			if existing == v {
				return
			}
		}
		out = append(out, v)
	}

	if strings.Contains(s, ":") && !strings.Contains(s, "#") {
		add(CanonicalConversationKey(s))
		return out
	}
	if strings.Contains(s, "#") && !strings.Contains(s, ":") {
		parts := strings.SplitN(s, "#", 3)
		switch len(parts) {
		case 3:
			if parts[0] != "" && parts[1] != "" && parts[2] != "" && parts[1] != "u" {
				add(parts[0] + ":" + parts[1] + "/" + parts[2])
			}
		case 2:
			if parts[0] != "" && parts[1] != "" {
				add(parts[0] + ":" + parts[1])
			}
		}
	}
	return out
}

// SameTopicID reports whether two topic identifiers refer to the same gateway topic.
func SameTopicID(a, b string) bool {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == "" || b == "" {
		return false
	}
	if a == b {
		return true
	}
	return CanonicalConversationKey(a) == CanonicalConversationKey(b)
}

func collectTopicAliases(ids ...string) []string {
	out := make([]string, 0, len(ids)*2)
	seen := make(map[string]bool, len(ids)*2)
	for _, id := range ids {
		for _, alias := range TopicIDAliases(id) {
			if !seen[alias] {
				seen[alias] = true
				out = append(out, alias)
			}
		}
	}
	return out
}

func sqlPlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

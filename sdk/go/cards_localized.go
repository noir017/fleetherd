package gatewayplugin

import "encoding/json"

// The wire has one field for a text and its translations; the structs keep a plain string beside an
// optional *LocalizedText. The wire types below shadow those fields of the struct's own encoding.

func cardText(plain string, localized *LocalizedText) *LocalizedText {
	if localized != nil && !localized.IsEmpty() {
		return localized
	}
	if plain == "" {
		return nil
	}
	return &LocalizedText{Plain: plain}
}

func splitCardText(wire *LocalizedText) (string, *LocalizedText) {
	if wire == nil {
		return "", nil
	}
	if len(wire.Translations) == 0 {
		return wire.Plain, nil
	}
	return wire.Default(), wire
}

type cardActionFields CardAction

type cardActionWire struct {
	*cardActionFields
	Label *LocalizedText `json:"label,omitempty"`
}

func (a CardAction) MarshalJSON() ([]byte, error) {
	return json.Marshal(cardActionWire{(*cardActionFields)(&a), cardText(a.Label, a.LabelLocalized)})
}

func (a *CardAction) UnmarshalJSON(data []byte) error {
	*a = CardAction{}
	wire := cardActionWire{cardActionFields: (*cardActionFields)(a)}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	a.Label, a.LabelLocalized = splitCardText(wire.Label)
	return nil
}

type postCardFields PostCardParams

type postCardWire struct {
	*postCardFields
	Title      *LocalizedText `json:"title,omitempty"`
	StatusText *LocalizedText `json:"statusText,omitempty"`
}

func (p PostCardParams) MarshalJSON() ([]byte, error) {
	return json.Marshal(postCardWire{(*postCardFields)(&p), cardText(p.Title, p.TitleLocalized), cardText(p.StatusText, p.StatusTextLocalized)})
}

func (p *PostCardParams) UnmarshalJSON(data []byte) error {
	*p = PostCardParams{}
	wire := postCardWire{postCardFields: (*postCardFields)(p)}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	p.Title, p.TitleLocalized = splitCardText(wire.Title)
	p.StatusText, p.StatusTextLocalized = splitCardText(wire.StatusText)
	return nil
}

type updateCardFields UpdateCardParams

type updateCardWire struct {
	*updateCardFields
	Title      *LocalizedText `json:"title,omitempty"`
	StatusText *LocalizedText `json:"statusText,omitempty"`
}

func (p UpdateCardParams) MarshalJSON() ([]byte, error) {
	return json.Marshal(updateCardWire{(*updateCardFields)(&p), cardText(p.Title, p.TitleLocalized), cardText(p.StatusText, p.StatusTextLocalized)})
}

func (p *UpdateCardParams) UnmarshalJSON(data []byte) error {
	*p = UpdateCardParams{}
	wire := updateCardWire{updateCardFields: (*updateCardFields)(p)}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	p.Title, p.TitleLocalized = splitCardText(wire.Title)
	p.StatusText, p.StatusTextLocalized = splitCardText(wire.StatusText)
	return nil
}

type closeCardFields CloseCardParams

type closeCardWire struct {
	*closeCardFields
	StatusText *LocalizedText `json:"statusText,omitempty"`
}

func (p CloseCardParams) MarshalJSON() ([]byte, error) {
	return json.Marshal(closeCardWire{(*closeCardFields)(&p), cardText(p.StatusText, p.StatusTextLocalized)})
}

func (p *CloseCardParams) UnmarshalJSON(data []byte) error {
	*p = CloseCardParams{}
	wire := closeCardWire{closeCardFields: (*closeCardFields)(p)}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	p.StatusText, p.StatusTextLocalized = splitCardText(wire.StatusText)
	return nil
}

package tools

import (
	"strings"
	"testing"
)

func f(v float64) *float64 { return &v }

func TestDecodeStations_maps_the_real_shape(t *testing.T) {
	st, err := decodeStations([]byte(nearestFixture), "B7", 0)
	if err != nil {
		t.Fatal(err)
	}
	s := st[0]
	if s.Name != "Blanca Madrid" || s.Brand != "Blanca" || s.Country != "ES" || s.Lat != 40.405278 || s.Lon != -3.703139 ||
		*s.Price != 1.879 || s.Currency != "EUR" || s.Unit != "L" || s.ReportedAt != "2026-10-27T04:37:35.719Z" || *s.DistanceKm != 1.29 {
		t.Errorf("station = %+v", s)
	}
	if st[2].Brand != "" {
		t.Errorf("null brand = %q", st[2].Brand)
	}
}

func TestDecodeStations_ev_fields(t *testing.T) {
	body := `{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[2,41]},"properties":{"name":"Charger","brand":null,"address":"","city":"Barcelona","fuelType":"EV","currency":"EUR","price":0.49,"powerKw":150,"evFees":{"sessionFee":1}}}]}`
	st, err := decodeStations([]byte(body), "EV", 0)
	if err != nil {
		t.Fatal(err)
	}
	if st[0].Unit != "kWh" || *st[0].PowerKw != 150 || st[0].EVFees["sessionFee"] != 1.0 {
		t.Errorf("station = %+v", st[0])
	}
}

func TestSummarisePrices_per_currency(t *testing.T) {
	got := summarisePrices([]Station{
		{Price: f(1.5), Currency: "EUR"}, {Price: f(1.7), Currency: "EUR"}, {Price: f(1.6), Currency: "EUR"}, {Price: f(1.9), Currency: "EUR"},
		{Price: f(7.1), Currency: "PLN"},
		{Price: nil},
	})
	if len(got) != 2 {
		t.Fatalf("summaries = %+v", got)
	}
	if e := got[0]; e.Currency != "EUR" || e.Count != 4 || e.Min != 1.5 || e.Max != 1.9 || e.Median != 1.65 {
		t.Errorf("EUR = %+v", e)
	}
	if p := got[1]; p.Currency != "PLN" || p.Median != 7.1 {
		t.Errorf("PLN = %+v", p)
	}
}

func TestNewStationList_sorts_then_limits(t *testing.T) {
	l := newStationList([]Station{
		{Name: "b", Price: f(2)}, {Name: "none"}, {Name: "a", Price: f(1)}, {Name: "c", Price: f(3)},
	}, "E5", "price", 3)
	if l.Found != 4 || l.Returned != 3 || l.Stations[0].Name != "a" || l.Stations[2].Name != "c" || l.Unit != "L" {
		t.Errorf("list = %+v", l)
	}
}

func TestPriceFallbackGroupsByNearestCurrency(t *testing.T) {
	list := newStationList([]Station{
		{Currency: "CHF", Price: f(1.749), RouteKm: f(3)},
		{Currency: "EUR", Price: f(1.899), RouteKm: f(1)},
		{Currency: "EUR", Price: f(1.799), RouteKm: f(2)},
	}, "B7", "price", 1)
	if got := list.Stations[0]; got.Currency != "EUR" || *got.Price != 1.799 {
		t.Errorf("first station = %+v", got)
	}
}

func TestPriceRankingWithPartialConversions(t *testing.T) {
	list := newStationList([]Station{
		{Name: "unpriced"},
		{Name: "local high", Currency: "PLN", Price: f(5), RouteKm: f(1)},
		{Name: "local other", Currency: "CHF", Price: f(1), RouteKm: f(2)},
		{Name: "local low", Currency: "PLN", Price: f(4), RouteKm: f(3)},
		{Name: "first tie", Currency: "EUR", Price: f(2), priceEUR: f(2), RouteKm: f(4)},
		{Name: "second tie", Currency: "CHF", Price: f(1.9), priceEUR: f(2), RouteKm: f(5)},
		{Name: "cheaper", Currency: "PLN", Price: f(6), priceEUR: f(1.5), RouteKm: f(6)},
		{Name: "free", Currency: "EUR", Price: f(0), priceEUR: f(0), RouteKm: f(7)},
	}, "EV", "price", 0)
	want := []string{"free", "cheaper", "first tie", "second tie", "local low", "local high", "local other", "unpriced"}
	if list.Found != len(want) || len(list.Stations) != len(want) || len(list.Prices) != 3 || list.Prices[2].Count != 3 {
		t.Fatalf("unexpected counts: %+v", list)
	}
	for i, name := range want {
		if got := list.Stations[i].Name; got != name {
			t.Errorf("station %d = %q, want %q", i, got, name)
		}
	}
	if !strings.Contains(list.PriceRankingNote, "EUR") || !strings.Contains(list.PriceRankingNote, "grouped by currency") {
		t.Errorf("ranking note = %q", list.PriceRankingNote)
	}
}

package main

import (
	"cmp"
	"fmt"
	"slices"
)

const (
	sortBatchSize = 50 // CONFIG.AI_OLLAMA_BATCH_SIZE_DEFAULT; the scenario leaves the pref unset
)

// seedTab is one fixture tab: the page host and title the sorter sees, and the topic family
// the fixture was written for. The family is only used to judge the model's grouping afterwards;
// the model never sees it and nothing about group names is predetermined.
type seedTab struct {
	ID     int
	Host   string
	Title  string
	Family string
	Batch  int // the batch (at the default size 50) this tab is opened into
}

// familySpec lists the titles one topic family contributes to one batch from one host.
type familySpec struct {
	batch  int
	family string
	host   string
	titles []string
}

// Each family has one host per batch. The extension cuts batches from the tab strip order (and
// only sorts inside a batch), so batch membership comes from openOrder below, not from hostnames.
var sortBatchSpecs = []familySpec{
	{1, "Python", "docs-python", []string{"Python docs: asyncio tasks and coroutines", "Python docs: dataclasses module reference", "Python docs: pathlib object-oriented paths", "Python docs: typing generics and protocols", "Python docs: itertools recipes", "Python docs: logging cookbook"}},
	{1, "Rust", "crates-rust", []string{"Rust docs: ownership and borrowing explained", "Rust std docs: Vec and slices", "Rust docs: error handling with Result", "Rust docs: lifetimes in function signatures", "Rust docs: iterator adaptors"}},
	{1, "Cooking", "cookbook-kitchen", []string{"Sourdough starter guide for beginners", "Weeknight chicken thighs with lemon and herbs", "How to cook perfect risotto", "Knife skills: dicing an onion quickly", "Homemade pasta dough with two ingredients", "Easy vegetarian chili recipe", "Cast iron skillet care and seasoning"}},
	{1, "Travel", "flights-trips", []string{"Cheap flights from Boston to Reykjavik", "Kyoto 3 day itinerary for first-time visitors", "Compare flight prices to Lisbon in spring", "Last minute flight deals from Chicago", "Book a train from Paris to Amsterdam", "Airline baggage fees compared"}},
	{1, "GPU", "benchmarks-gpu", []string{"RTX 4070 Super review and benchmarks", "Radeon RX 7800 XT vs GeForce RTX 4070", "GPU power consumption and efficiency tests", "Best graphics card for 1440p gaming", "Ray tracing performance across current GPUs", "GPU thermals and fan noise roundup"}},
	{1, "Yu-Gi-Oh", "cards-ygo", []string{"Blue-Eyes White Dragon card prices and printings", "Dark Magician deck list and combos", "Yu-Gi-Oh banlist update and format changes", "Best budget decks for Yu-Gi-Oh locals", "Yu-Gi-Oh card database search by archetype", "Yu-Gi-Oh Master Duel tier list this season"}},
	{1, "News", "daily-news", []string{"City council approves new bike lane budget", "Local library extends weekend opening hours", "Heat wave warning issued for the coast", "School board debates later start times", "Transit agency announces fare changes next month", "Farmers market returns to the riverfront"}},
	{1, "Gardening", "allotment-garden", []string{"Companion planting chart for tomatoes", "When to prune apple trees in winter", "Raised bed soil mix recipe", "Composting for small balconies", "How to grow garlic from cloves", "Dealing with aphids on roses", "Seed starting schedule for spring vegetables", "Mulching tips to keep weeds down"}},

	{2, "Python", "learn-python", []string{"Python tutorial: build a web scraper step by step", "Python tutorial for beginners: variables and loops", "Learn Python decorators with simple examples", "Python tutorial: testing with pytest from scratch", "Python tutorial: working with CSV and JSON files", "Beginner project: a command-line todo app in Python"}},
	{2, "Rust", "learn-rust", []string{"Rust tutorial: build a command-line grep clone", "Learn Rust: structs and enums for beginners", "Rust tutorial: async programming with tokio", "Rust by example: pattern matching", "Rust tutorial: writing unit tests with cargo", "Beginner project: a tiny HTTP server in Rust"}},
	{2, "Cooking", "kitchen-notes", []string{"Slow cooker beef stew with red wine", "Quick pickles with a simple brine", "Homemade ramen broth from scratch", "How to temper chocolate at home", "Crispy roast potatoes recipe", "Thai green curry from scratch", "Meal prep ideas for a busy week"}},
	{2, "Travel", "hotels-booking", []string{"Boutique hotels in Barcelona old town", "Hostel vs hotel in Barcelona compared", "Book a beach villa in Bali", "Hotel deals in Tokyo near Shinjuku", "Apartment rentals in Lisbon for a month", "Hotels near Rome Termini station"}},
	{2, "GPU", "hardware-reviews", []string{"Intel Arc B580 review and driver update", "DLSS 3 frame generation explained", "How much VRAM do you need for 4K gaming", "Undervolting a graphics card for lower temperatures", "Used GPU buying guide and price tracker", "PCIe 5.0 graphics card compatibility", "Best power supply for a high end GPU"}},
	{2, "Yu-Gi-Oh", "meta-ygo", []string{"Snake-Eye deck profile and tech choices", "Yu-Gi-Oh ruling database for chain timing", "Yu-Gi-Oh tournament results and top cuts", "Tearlaments combo guide step by step", "Yu-Gi-Oh starter deck upgrade guide", "How to read Yu-Gi-Oh card text correctly"}},
	{2, "News", "newswire", []string{"Regional airport opens expanded terminal", "Storm damage cleanup continues downtown", "University researchers publish coastal erosion study", "Hospital opens new pediatric wing", "Mayor outlines housing plan for next decade", "Power outage affects thousands overnight"}},
	{2, "Gardening", "greenhouse-tips", []string{"Greenhouse heating options for winter", "Growing peppers from seed indoors", "Hydroponic lettuce for beginners", "Watering schedule for container herbs", "How to build a cold frame", "Organic fertilizer comparison for vegetables"}},

	{3, "Python", "realpython-notes", []string{"Python docs: functools lru_cache and partial", "Python tutorial: object-oriented programming basics", "Python docs: subprocess module reference"}},
	{3, "Rust", "rustacean-notes", []string{"Rust docs: smart pointers Box Rc and Arc", "Rust tutorial: traits and generics", "Rust docs: cargo workspaces"}},
	{3, "Cooking", "recipes-table", []string{"Fluffy buttermilk pancakes", "Classic French onion soup", "No-knead bread in a dutch oven"}},
	{3, "Travel", "routes-travel", []string{"Overnight ferry from Athens to Santorini", "Day trips from Rome without a car", "Visa rules for visiting Japan for 90 days"}},
	{3, "GPU", "rigs-reviews", []string{"RTX 4090 workstation build log", "Upgrading an old PC with a new graphics card"}},
	{3, "Yu-Gi-Oh", "tcg-prices", []string{"Yu-Gi-Oh singles price tracker for ultra rares", "Yu-Gi-Oh sealed booster box prices"}},
	{3, "News", "world-times", []string{"Election officials explain the vote counting timeline", "Port authority reports record cargo volume"}},
	{3, "Gardening", "yard-journal", []string{"Lawn aeration and overseeding guide", "Attracting pollinators to a small yard"}},
}

// buildSeedTabs expands sortBatchSpecs into fixture tabs with stable IDs.
func buildSeedTabs() []seedTab {
	var tabs []seedTab
	for _, spec := range sortBatchSpecs {
		for _, title := range spec.titles {
			tabs = append(tabs, seedTab{ID: len(tabs), Host: spec.host + ".localhost", Title: title, Family: spec.family, Batch: spec.batch})
		}
	}
	return tabs
}

// openOrder returns the tabs in the order they are opened, and so the order the extension
// batches them in: grouped by intended batch, pseudo-randomly shuffled inside each batch so the
// BEFORE sidebar looks like a real unsorted tab strip. The shuffle is a fixed LCG, stable
// across Go versions.
func openOrder(tabs []seedTab) []seedTab {
	out := slices.Clone(tabs)
	slices.SortStableFunc(out, func(a, b seedTab) int { return cmp.Compare(a.Batch, b.Batch) })
	state := uint64(20261221)
	for start := 0; start < len(out); {
		end := start
		for end < len(out) && out[end].Batch == out[start].Batch {
			end++
		}
		seg := out[start:end]
		for i := len(seg) - 1; i > 0; i-- {
			state = state*6364136223846793005 + 1442695040888963407
			j := int((state >> 33) % uint64(i+1))
			seg[i], seg[j] = seg[j], seg[i]
		}
		start = end
	}
	return out
}

// fixtureTabs returns the fixture in open order. n > 0 keeps n tabs spread evenly across it
// (so a small debugging run still has families in several batches); n <= 0 or n >= 120 keeps all.
func fixtureTabs(n int) []seedTab {
	ordered := openOrder(buildSeedTabs())
	if n <= 0 || n >= len(ordered) {
		return ordered
	}
	out := make([]seedTab, 0, n)
	for i := range n {
		out = append(out, ordered[i*len(ordered)/n])
	}
	return out
}

// planBatches cuts the open-order tabs into the consecutive slices the extension batches.
func planBatches(tabs []seedTab, size int) [][]seedTab {
	var out [][]seedTab
	for start := 0; start < len(tabs); start += size {
		out = append(out, tabs[start:min(start+size, len(tabs))])
	}
	return out
}

func pagePath(id int) string { return fmt.Sprintf("/p/%d", id) }

// familyByTitle maps each fixture title to its topic family.
func familyByTitle(tabs []seedTab) map[string]string {
	out := make(map[string]string, len(tabs))
	for _, t := range tabs {
		out[t.Title] = t.Family
	}
	return out
}

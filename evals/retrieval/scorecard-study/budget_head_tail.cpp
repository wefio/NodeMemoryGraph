#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <vector>

#ifdef _WIN32
#define NMG_EXPORT extern "C" __declspec(dllexport)
#else
#define NMG_EXPORT extern "C"
#endif

namespace {
constexpr std::array<int, 6> cutoffs{5, 10, 20, 50, 100, 200};
constexpr int head_slots = 25;
constexpr double unavailable = -std::numeric_limits<double>::infinity();

void score_slot(const double* base, const double* planes, const double* curve,
                const double* state, double* scores, int size) {
  const double* f1 = planes + size;
  const double* f2 = planes + 2 * size;
  const double* f3 = planes + 3 * size;
  const double* f4 = planes + 4 * size;
  #pragma omp simd
  for (int i = 0; i < size; ++i) {
    scores[i] = base[i] + curve[1] * f1[i] + curve[2] * f2[i] +
                curve[3] * f3[i] + curve[4] * f4[i] + state[i];
  }
}

int first_maximum(const double* scores, int size) {
  double best = unavailable;
  #pragma omp simd reduction(max:best)
  for (int i = 0; i < size; ++i) {
    best = std::max(best, scores[i]);
  }
  return static_cast<int>(std::find(scores, scores + size, best) - scores);
}

void update_state(const std::uint8_t* links, const double* overlaps,
                  double link_weight, double duplicate_weight,
                  double* max_link, double* max_overlap, double* state, int size) {
  #pragma omp simd
  for (int i = 0; i < size; ++i) {
    max_link[i] = std::max(max_link[i], static_cast<double>(links[i]));
    max_overlap[i] = std::max(max_overlap[i], overlaps[i]);
    state[i] = link_weight * max_link[i] - duplicate_weight * max_overlap[i];
  }
}

int tail_rank(const double* scores, int target, int size, int head) {
  const double value = scores[target];
  int ahead = 0;
  #pragma omp simd reduction(+:ahead)
  for (int i = 0; i < target; ++i) {
    ahead += scores[i] >= value;
  }
  #pragma omp simd reduction(+:ahead)
  for (int i = target + 1; i < size; ++i) {
    ahead += scores[i] > value;
  }
  return head + 1 + ahead;
}

struct Scratch {
  std::vector<double> base, scores, state, links, overlap;
  explicit Scratch(int size)
      : base(size), scores(size), state(size), links(size), overlap(size) {}
};

void replay_profile(const double* planes, const double* curves,
                    const double* weights, const std::uint8_t* links,
                    const double* overlap, const std::uint64_t* gold,
                    const std::vector<int>& targets, std::uint64_t union_gold,
                    int size, Scratch& scratch, std::uint64_t* out) {
  std::copy_n(planes, size, scratch.base.begin());
  std::fill(scratch.state.begin(), scratch.state.end(), 0.0);
  std::fill(scratch.links.begin(), scratch.links.end(), 0.0);
  std::fill(scratch.overlap.begin(), scratch.overlap.end(), 0.0);
  const bool dynamic = weights[0] != 0 || weights[1] != 0;
  const int head = std::min(head_slots, size);
  std::uint64_t hits = 0;
  std::size_t cutoff = 0;
  for (int k = 1; k <= head; ++k) {
    score_slot(scratch.base.data(), planes, curves + (k - 1) * 5,
               scratch.state.data(), scratch.scores.data(), size);
    const int winner = first_maximum(scratch.scores.data(), size);
    hits |= gold[winner];
    scratch.base[winner] = unavailable;
    if (k == cutoffs[cutoff]) {
      out[cutoff++] = hits;
    }
    if (hits == union_gold) {
      std::fill(out + cutoff, out + cutoffs.size(), hits);
      return;
    }
    if (dynamic) {
      const auto offset = static_cast<std::size_t>(winner) * size;
      update_state(links + offset, overlap + offset, weights[0], weights[1],
                   scratch.links.data(), scratch.overlap.data(), scratch.state.data(), size);
    }
  }
  std::fill(out + cutoff, out + cutoffs.size(), hits);
  if (head == size) return;

  // The captured slot-60 curve supplies the common tail. Keep the state
  // after the head fixed. Only relevant candidates can change evidence hits.
  score_slot(scratch.base.data(), planes, curves + head_slots * 5,
             scratch.state.data(), scratch.scores.data(), size);
  for (const int target : targets) {
    if (scratch.base[target] == unavailable || (gold[target] & ~hits) == 0) continue;
    const int rank = tail_rank(scratch.scores.data(), target, size, head);
    for (std::size_t i = cutoff; i < cutoffs.size(); ++i) {
      if (rank <= cutoffs[i]) out[i] |= gold[target];
    }
  }
}
}  // namespace

NMG_EXPORT void nmg_budget_replay(
    const double* planes, const double* curves, const double* weights,
    const std::uint8_t* links, const double* overlap, const std::uint64_t* gold,
    int size, int count, std::uint64_t* out) {
  Scratch scratch(size);
  std::uint64_t union_gold = 0;
  std::vector<int> targets;
  for (int i = 0; i < size; ++i) {
    if (gold[i]) targets.push_back(i);
    union_gold |= gold[i];
  }
  if (!union_gold) {
    std::fill_n(out, count * cutoffs.size(), 0);
    return;
  }
  for (int p = 0; p < count; ++p) {
    replay_profile(planes + static_cast<std::size_t>(p) * 5 * size, curves,
                   weights + p * 2, links, overlap, gold, targets, union_gold,
                   size, scratch, out + p * cutoffs.size());
  }
}

NMG_EXPORT std::uint64_t nmg_budget_loss(
    std::uint64_t retained, const std::uint64_t* alternatives,
    const std::int32_t* offsets, const std::uint64_t* costs, std::int32_t count) {
  std::uint64_t loss = 0;
  const std::uint64_t removed = ~retained;
  for (std::int32_t i = 0; i < count; ++i) {
    bool reached = false;
    for (std::int32_t j = offsets[i]; j < offsets[i + 1]; ++j) {
      if ((alternatives[j] & removed) == 0) {
        reached = true;
        break;
      }
    }
    if (!reached) loss += costs[i];
  }
  return loss;
}

package pool

import (
	"context"
	"fmt"
	jobs "sync"
)

var limit = double(4)

type Pool struct {
	mu   jobs.Mutex
	work chan int
}

func (p *Pool) Run(ctx context.Context, tasks []int) (int, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan int)
	go func() {
		for _, task := range tasks {
			results <- double(task)
		}
		close(results)
	}()
	total := 0
outer:
	for {
		select {
		case value, ok := <-results:
			if !ok {
				break outer
			}
			total += value
		case <-ctx.Done():
			return total, ctx.Err()
		}
	}
	switch {
	case total > limit:
		total = limit
		fallthrough
	case total == 0:
		fmt.Println("edge")
	default:
		check(total)
	}
	return total, nil
}

func double(n int) int { return n * 2 }

func check(n int) {
	if n < 0 && n != -1 {
		panic("negative")
	}
	for i := 0; i < n; i++ {
		if i%2 == 0 {
			continue
		}
	}
}

func tally(counts map[int]int, n int) {
	counts[double(n)] += 1
}

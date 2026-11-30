//go:build !ee

package main

import "context"

// contactLeader: the Community edition is one process, always the one.
func contactLeader(context.Context) func() bool { return nil }

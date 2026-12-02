# 同一文件内演示 AT&T 与 Intel 两种语法的切换。
# 用命令面板执行「汇编: 切换 AT&T / Intel 语法」在文件头部插入切换指令。

.equ BUFSIZE, 8 * 4 + 2          # 行尾会显示 = 0x22 (34)
.section .text
.globl _start
.type _start, @function
_start:
    movq $1, %rax          # AT&T: 立即数带 $，寄存器带 %
    movq $BUFSIZE, %rcx    # 引用上面的常量
    lea 8(%rbp,%rbx,4), %rsi
    call *%rax
    jmp 1f
1:
    ret

# 后面 call offset foo 的目标：定义在 main 之前也能被跨行登记。
foo:
    ret

.intel_syntax noprefix

.text
.globl main
main:
    push rbp               # Intel: 寄存器不带前缀
    mov rbp, rsp
    mov eax, DWORD PTR [rbp-4]
    mov edx, 1             #= 1 << 4    # 行尾显示 = 0x10 (16)
    lea rax, [rbx+rcx*4+8]
    cmp eax, 0x10
    jne .L2
    call offset foo
.L2:
    leave
    ret
